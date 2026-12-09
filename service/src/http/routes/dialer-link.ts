/**
 * Dialer link settings (ops_admin, console only: API keys cannot reach /api/admin/*).
 *   GET  /api/admin/dialer-link        {url, enabled, token: {set, hint}, updatedAt, updatedBy, lastSend}
 *   PUT  /api/admin/dialer-link        {url?, token?, enabled?}  token: a new one replaces the old; null removes it (and switches off)
 *   POST /api/admin/dialer-link/test   posts {"event":"test"} to the dialer now -> {status, ok, body}
 *   GET  /api/admin/dialer-link/health is the connection working? what the dialer's key did in the last 24 hours, warnings (see services/dialer-health.ts)
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { RecordRef } from "../../schemas/canonical.js";
import { requireRole } from "../auth.js";
import { HttpError, type RouteCtx } from "../types.js";
import { user } from "./access.js";
import { dialerHealth } from "../../services/dialer-health.js";
import { dialerLinkView, dialerUrlProblem, lastDialerSend, loadDialerLink, saveDialerLink, sendDialerTest } from "../../services/dialer-link.js";

export function registerDialerLink(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps } = ctx;
  const admin = { preHandler: requireRole("ops_admin") };
  const view = async () => dialerLinkView(await loadDialerLink(deps), await lastDialerSend(deps));

  api.get("/admin/dialer-link", admin, view);
  api.get("/admin/dialer-link/health", admin, async () => dialerHealth(deps));

  api.put<{ Body: { url?: unknown; token?: unknown; enabled?: unknown } | undefined }>("/admin/dialer-link", admin, async (req) => {
    const b = req.body ?? {};
    const cur = await loadDialerLink(deps);
    const next = { ...cur };
    const changed: string[] = [];
    if (b.url !== undefined) {
      const url = b.url === null || b.url === "" ? null : typeof b.url === "string" ? b.url.trim() : "x";
      if (url) {
        const problem = dialerUrlProblem(url, deps.env.NODE_ENV === "production");
        if (problem) throw new HttpError(400, "invalid", { message: problem });
      }
      if (url !== cur.url) { next.url = url; changed.push("address"); }
    }
    if (b.token !== undefined) {
      if (b.token === null || b.token === "") { if (cur.token) { next.token = null; next.enabled = false; changed.push("token removed"); } }
      else {
        const token = typeof b.token === "string" ? b.token.trim() : "";
        if (token.length < 20 || token.length > 500 || /\s/.test(token)) throw new HttpError(400, "invalid", { message: "Paste the token the dialer showed (20 to 500 characters, no spaces)" });
        next.token = token; changed.push("token");
      }
    }
    if (b.enabled !== undefined) {
      if (typeof b.enabled !== "boolean") throw new HttpError(400, "invalid", { message: "enabled must be true or false" });
      if (b.enabled && (!next.url || !next.token)) throw new HttpError(400, "invalid", { message: "Save the dialer's address and token first" });
      if (b.enabled !== cur.enabled) { next.enabled = b.enabled; changed.push(b.enabled ? "switched on" : "switched off"); }
    }
    if (!changed.length) return view();
    const by = user(req).id;
    next.updatedAt = deps.clock.now().toISOString(); next.updatedBy = by;
    await saveDialerLink(deps, next);
    await deps.stores.audit.append({
      // audit_log.record_type is free text; "dialer_link" is outside the CRM RecordType enum on purpose. The token is never audited.
      record: { type: "dialer_link", id: "dialer" } as unknown as RecordRef, action: "dialer_link_updated",
      fields: { changed: { after: changed.join(", ") }, ...(changed.includes("address") ? { url: { before: cur.url, after: next.url } } : {}) },
      source: "console", workflowVersion: deps.env.WORKFLOW_VERSION, actorType: "human", actorId: by, reason: `Dialer link: ${changed.join(", ")}`,
    });
    req.activity = { label: `Dialer link: ${changed.join(", ")}` };
    return view();
  });

  /** Only a connected dialer's key (one that can act for any person) may set its own link. */
  const dialerKey = async (req: FastifyRequest) => {
    const row = req.apiKey?.id ? await deps.stores.apiKeys?.get(req.apiKey.id) : null;
    if (!row?.actsForAny) throw new HttpError(403, "forbidden", { message: "Only a dialer's API key (one that can act for any person) can use this endpoint" });
    return row;
  };

  // GET /api/dialer-link (dialer key): {url, enabled, lastEventAt, lastStatus, lastError}. Never the token.
  api.get("/dialer-link", async (req) => {
    await dialerKey(req);
    const [l, last] = [await loadDialerLink(deps), await lastDialerSend(deps)];
    return { url: l.url, enabled: l.enabled, lastEventAt: last?.at ?? null, lastStatus: last?.status ?? null, lastError: last && !last.ok ? last.error ?? null : null };
  });

  // PUT /api/dialer-link (dialer key) {url, token}: saves the Dialer link, switches it on, then sends {"event":"test"} -> {ok, status}.
  api.put<{ Body: { url?: unknown; token?: unknown } | undefined }>("/dialer-link", async (req) => {
    const row = await dialerKey(req);
    const b = req.body ?? {};
    const url = typeof b.url === "string" ? b.url.trim() : "";
    if (!url) throw new HttpError(400, "invalid", { message: "url is required" });
    const problem = dialerUrlProblem(url, deps.env.NODE_ENV === "production");
    if (problem) throw new HttpError(400, "invalid", { message: problem });
    const token = typeof b.token === "string" ? b.token.trim() : "";
    if (token.length < 20 || token.length > 500 || /\s/.test(token)) throw new HttpError(400, "invalid", { message: "token must be 20 to 500 characters, no spaces" });
    const cur = await loadDialerLink(deps);
    const by = `api:${row.id}`;
    const next = { url, token, enabled: true, updatedAt: deps.clock.now().toISOString(), updatedBy: by };
    await saveDialerLink(deps, next);
    const r = await sendDialerTest(deps, next);
    // An address that redirects is not used: the token only ever goes to the address given.
    if (r.status >= 300 && r.status < 400) await saveDialerLink(deps, { ...next, enabled: false });
    const on = !(r.status >= 300 && r.status < 400);
    await deps.stores.audit.append({
      record: { type: "dialer_link", id: "dialer" } as unknown as RecordRef, action: "dialer_link_updated",
      fields: { changed: { after: `set by API key${on ? ", switched on" : " (address redirects: left off)"}` }, url: { before: cur.url, after: url } },
      source: "api", workflowVersion: deps.env.WORKFLOW_VERSION, actorType: "human", actorId: by, reason: `Dialer link set by API key "${row.name}"`,
    });
    req.activity = { label: `Dialer link set by API key ${row.name}: test ${r.ok ? "accepted" : `failed (${r.status || "no answer"})`}` };
    return { ok: r.ok, status: r.status, ms: r.ms, ...(r.ok ? {} : { error: r.body || `HTTP ${r.status}` }) };
  });

  api.post("/admin/dialer-link/test", admin, async (req) => {
    const link = await loadDialerLink(deps);
    if (!link.url || !link.token) throw new HttpError(400, "invalid", { message: "Save the dialer's address and token first" });
    const r = await sendDialerTest(deps, link);
    req.activity = { label: `Sent a test event to the dialer: ${r.ok ? "accepted" : `failed (${r.status || "no answer"})`}` };
    return r;
  });
}
