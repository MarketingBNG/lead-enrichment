/**
 * Per-user Gmail consent (MAILBOX_PROVIDER=gmail_oauth; services/mailbox-connect.ts). Off by default: every route answers 404
 * not_enabled until it is configured. Nothing here ever returns, logs or audits a token, code or state.
 * GET    /api/mailbox/connection            the signed-in user's own connection (connected, since when, scope, coverage)
 * POST   /api/mailbox/connect               -> { url }: Google's consent page for the user's OWN mailbox
 * POST   /api/mailbox/oauth/callback        { code, state } from the console's callback page -> { mailbox }
 * DELETE /api/mailbox/connection            disconnect own mailbox (revoke at Google, delete the grant)
 * DELETE /api/mailbox/connections/:mailbox  managers / ops admins: disconnect someone's mailbox (e.g. they left)
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { requireRole } from "../auth.js";
import { HttpError, type RouteCtx } from "../types.js";
import { user } from "./access.js";
import { scopeOf } from "../../services/dept-scope.js";
import { completeConnect, ConnectError, connectionStatus, disconnect, startConnect, type ConnectConfig } from "../../services/mailbox-connect.js";

const STATUS: Record<ConnectError["code"], number> = { not_enabled: 404, no_email: 400, not_allowed: 403, bad_state: 400, scope: 400, no_refresh_token: 400, wrong_account: 403, unconfirmed: 502, not_connected: 404 };

export function registerMailbox(api: FastifyInstance, ctx: RouteCtx, connect: ConnectConfig | null): void {
  const { deps } = ctx;
  const on = () => { if (!connect) throw new HttpError(404, "not_enabled", { message: "Mailbox connection is not switched on." }); return connect; };
  /** Never log the body (it may hold the OAuth code and state). */
  const quiet = (req: FastifyRequest) => { req.activity = { details: null }; };
  /** The signed-in user's address: from the signed console session; a dev-login session has none, so the CRM user's is used. */
  const me = async (req: FastifyRequest): Promise<{ id: string; email?: string }> => {
    const u = user(req);
    const email = u.email ?? (await deps.crm.listUsers().catch(() => [])).find((x) => x.id === u.id)?.email;
    return { id: u.id, ...(email ? { email } : {}) };
  };
  const wrap = async <T>(f: () => Promise<T>): Promise<T> => {
    try { return await f(); }
    catch (err) { if (err instanceof ConnectError) throw new HttpError(STATUS[err.code], err.code, { message: err.message }); throw err; }
  };

  api.get("/mailbox/connection", async (req) => ({ enabled: !!connect, ...(connect ? await connectionStatus(deps, (await me(req)).email) : {}) }));
  api.post("/mailbox/connect", async (req) => { quiet(req); const c = on(); const u = await me(req); return wrap(() => startConnect(deps, c, u)); });
  api.post<{ Body: { code?: unknown; state?: unknown } | undefined }>("/mailbox/oauth/callback", async (req) => {
    quiet(req);
    const c = on(); const u = await me(req);
    const code = typeof req.body?.code === "string" ? req.body.code : "", state = typeof req.body?.state === "string" ? req.body.state : "";
    return wrap(() => completeConnect(deps, c, u, code, state));
  });
  api.delete("/mailbox/connection", async (req) => {
    quiet(req); const c = on(); const { email } = await me(req);
    if (!email) throw new HttpError(400, "no_email");
    return wrap(() => disconnect(deps, c, email, "disconnected by its owner"));
  });
  api.delete<{ Params: { mailbox: string } }>("/mailbox/connections/:mailbox", { preHandler: requireRole("manager", "ops_admin") }, async (req) => {
    quiet(req); const c = on();
    // A department manager only for their own department's people (as in the reports); ops admins for anyone.
    const scope = await scopeOf(deps, req);
    if (!scope.all && !scope.emails.has(req.params.mailbox.trim().toLowerCase())) throw new HttpError(403, "forbidden", { message: "Not in your department." });
    return wrap(() => disconnect(deps, c, req.params.mailbox, `disconnected by ${user(req).email ?? user(req).id}`));
  });
}
