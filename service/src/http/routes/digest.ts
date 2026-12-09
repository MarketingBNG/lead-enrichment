/**
 * Manager digest settings (ops_admin, console only: API keys cannot reach /api/admin/*).
 *   GET  /api/admin/digest           {url: {set, host, hint}, enabled, hourIst, updatedAt, updatedBy, lastSend}
 *   PUT  /api/admin/digest           {url?, enabled?}  url: the channel's incoming-webhook address; null removes it (and switches off)
 *   GET  /api/admin/digest/preview   {text, day, weekly}: today's digest, not sent
 *   POST /api/admin/digest/send      sends today's digest now -> {ok, status, error?, text}
 */
import type { FastifyInstance } from "fastify";
import type { RecordRef } from "../../schemas/canonical.js";
import { requireRole } from "../auth.js";
import { HttpError, type RouteCtx } from "../types.js";
import { user } from "./access.js";
import { buildDigest, digestUrlProblem, digestView, lastDigestSend, loadDigestSettings, saveDigestSettings, sendDigest } from "../../services/digest.js";

export function registerDigest(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps } = ctx;
  const admin = { preHandler: requireRole("ops_admin") };
  const view = async () => digestView(await loadDigestSettings(deps), await lastDigestSend(deps));

  api.get("/admin/digest", admin, view);

  api.put<{ Body: { url?: unknown; enabled?: unknown } | undefined }>("/admin/digest", admin, async (req) => {
    // The address holds the channel's key: keep the request body (and so the address) out of the activity log, also when the request is refused.
    req.activity = { details: null };
    const b = req.body ?? {};
    const cur = await loadDigestSettings(deps);
    const next = { ...cur };
    const changed: string[] = [];
    if (b.url !== undefined) {
      if (b.url === null || b.url === "") { if (cur.url) { next.url = null; next.enabled = false; changed.push("address removed"); } }
      else {
        const url = typeof b.url === "string" ? b.url.trim() : "";
        const problem = url.length > 2000 ? "The address is too long" : digestUrlProblem(url, deps.env.NODE_ENV === "production");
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
    await saveDigestSettings(deps, next);
    await deps.stores.audit.append({
      // The address holds the channel's key: only its host is audited.
      record: { type: "digest", id: "manager" } as unknown as RecordRef, action: "digest_settings_updated",
      fields: { changed: { after: changed.join(", ") } }, source: "console", workflowVersion: deps.env.WORKFLOW_VERSION,
      actorType: "human", actorId: by, reason: `Manager digest: ${changed.join(", ")}`,
    });
    req.activity = { label: `Manager digest: ${changed.join(", ")}`, details: null };
    return view();
  });

  api.get("/admin/digest/preview", admin, async () => buildDigest(deps));

  api.post("/admin/digest/send", admin, async (req) => {
    const s = await loadDigestSettings(deps);
    if (!s.url) throw new HttpError(400, "invalid", { message: "Save the channel's address first" });
    const r = await sendDigest(deps, { manual: true });
    req.activity = { label: `Sent the manager digest now: ${r.ok ? "delivered" : `failed (${r.status || "no answer"})`}` };
    return { ok: r.ok, status: r.status, ...(r.error ? { error: r.error } : {}), text: r.text };
  });
}
