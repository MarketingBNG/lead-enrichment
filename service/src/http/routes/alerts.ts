/**
 * Alert channel settings (ops_admin, console only: API keys cannot reach /api/admin/*).
 *   GET  /api/admin/alerts        {url: {set, host, hint}, enabled, sending: {source, host} | null, updatedAt, updatedBy, lastSend}
 *   PUT  /api/admin/alerts        {url?, enabled?}  url: the channel's incoming-webhook address; null removes it (and switches off)
 *   POST /api/admin/alerts/test   sends one test alert now -> {ok, status, error?, sentTo}
 */
import type { FastifyInstance } from "fastify";
import type { RecordRef } from "../../schemas/canonical.js";
import { requireRole } from "../auth.js";
import { HttpError, type RouteCtx } from "../types.js";
import { user } from "./access.js";
import { alertUrlProblem, alertView, lastAlertSend, loadAlertSettings, saveAlertSettings, sendAlertTest } from "../../services/alerts.js";

export function registerAlerts(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps } = ctx;
  const admin = { preHandler: requireRole("ops_admin") };
  const envUrl = () => deps.env.ALERT_WEBHOOK_URL?.trim() || undefined;
  const view = async () => alertView(await loadAlertSettings(deps, { fresh: true }), envUrl(), await lastAlertSend(deps));

  api.get("/admin/alerts", admin, view);

  api.put<{ Body: { url?: unknown; enabled?: unknown } | undefined }>("/admin/alerts", admin, async (req) => {
    // The address holds the channel's key: keep the request body out of the activity log, also when the request is refused.
    req.activity = { details: null };
    const b = req.body ?? {};
    const cur = await loadAlertSettings(deps, { fresh: true });
    const next = { ...cur };
    const changed: string[] = [];
    if (b.url !== undefined) {
      if (b.url === null || b.url === "") { if (cur.url) { next.url = null; next.enabled = false; changed.push("address removed"); } }
      else {
        const url = typeof b.url === "string" ? b.url.trim() : "";
        const problem = url.length > 2000 ? "The address is too long" : alertUrlProblem(url, deps.env.NODE_ENV === "production");
        if (problem) throw new HttpError(400, "invalid", { message: problem });
        if (url !== cur.url) { next.url = url; changed.push("address"); }
      }
    }
    if (b.enabled !== undefined) {
      if (typeof b.enabled !== "boolean") throw new HttpError(400, "invalid", { message: "enabled must be true or false" });
      if (b.enabled && !next.url) throw new HttpError(400, "invalid", { message: "Save the channel's address first" });
      if (b.enabled !== cur.enabled) { next.enabled = b.enabled; changed.push(b.enabled ? "switched on" : "switched off"); }
    }
    if (!changed.length) return view();
    const by = user(req).id;
    next.updatedAt = deps.clock.now().toISOString(); next.updatedBy = by;
    await saveAlertSettings(deps, next);
    await deps.stores.audit.append({
      // The address holds the channel's key: it is never audited.
      record: { type: "alerts", id: "channel" } as unknown as RecordRef, action: "alert_channel_updated",
      fields: { changed: { after: changed.join(", ") } }, source: "console", workflowVersion: deps.env.WORKFLOW_VERSION,
      actorType: "human", actorId: by, reason: `Alert channel: ${changed.join(", ")}`,
    });
    req.activity = { label: `Alert channel: ${changed.join(", ")}`, details: null };
    return view();
  });

  api.post("/admin/alerts/test", admin, async (req) => {
    const r = await sendAlertTest(deps, envUrl());
    if (r.sentTo === null) throw new HttpError(400, "invalid", { message: r.error ?? "No channel is set" });
    req.activity = { label: `Sent a test alert: ${r.ok ? "delivered" : `failed (${r.status || "no answer"})`}` };
    return r;
  });
}
