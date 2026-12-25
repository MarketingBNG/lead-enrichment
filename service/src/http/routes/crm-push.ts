/**
 * Sales OS data sent to the CRM's Sales OS fields (services/crm-push.ts). Admins only.
 *   GET  /api/crm-push            mode, how many were sent, wait or fail
 *   GET  /api/crm-push/usage      today's Zoho and AI calls, credits and refusals ({days} back)
 *   POST /api/crm-push/preview    {ids?: up to 10} what would be sent and the totals; sends nothing
 *   POST /api/crm-push/mode       {mode: off|test|on, testIds?, load?, workflows?, loadSince?}
 *   POST /api/crm-push/run        send what waits now
 *   POST /api/crm-push/guard      {id} a test lead: proves the CRM refuses a write over someone else's change
 *   POST /api/crm-push/strict-fill {on: true|false} stricter rules for what goes into empty CRM fields (off by default)
 *   GET  /api/crm-push/filled     {after?, limit?} every value we put in an empty CRM field and what speaks against it; no CRM call
 *   POST /api/crm-push/take-back  {id, fields, dryRun?} empties those fields if they still hold exactly what we put there (dryRun unless false)
 */
import type { FastifyInstance } from "fastify";
import { requireRole } from "../auth.js";
import { HttpError, type RouteCtx } from "../types.js";
import { user } from "./access.js";
import type { FillKey } from "../../core/crm-fill-rules.js";
import { apiUsage } from "../../services/api-usage.js";
import { checkGuard, crmPushTick, previewPush, filledReport, pushStatus, savePushConfig, saveStrictFill, takeBack } from "../../services/crm-push.js";

const FIELDS: FillKey[] = ["title", "linkedinUrl", "secondaryEmail", "employeeCount", "annualRevenue"];
const idsOf = (v: unknown, max: number): string[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > max || v.some((x) => typeof x !== "string" || !/^\w{1,40}$/.test(x))) throw new HttpError(400, "invalid", { message: `Send up to ${max} lead ids.` });
  return [...new Set(v as string[])];
};
export function registerCrmPush(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps } = ctx;
  const admin = { preHandler: requireRole("ops_admin") };
  const ready = () => { if (!deps.stores.crmPush || !deps.crm.pushLeadData) throw new HttpError(409, "not_available", { message: "This CRM cannot take Sales OS data." }); };
  api.get("/crm-push", admin, async () => pushStatus(deps));
  api.get<{ Querystring: { days?: string } }>("/crm-push/usage", admin, async (req) => apiUsage(deps, Math.min(30, Math.max(0, Number(req.query.days) || 0))));
  api.post<{ Body: { ids?: unknown } | undefined }>("/crm-push/preview", admin, async (req) => previewPush(deps, idsOf(req.body?.ids, 10)));
  api.post<{ Body: { mode?: unknown; testIds?: unknown; load?: unknown; workflows?: unknown; loadSince?: unknown } | undefined }>("/crm-push/mode", admin, async (req) => {
    ready();
    const b = req.body ?? {}, mode = b.mode;
    if (mode !== "off" && mode !== "test" && mode !== "on") throw new HttpError(400, "invalid", { message: "mode must be off, test or on" });
    const testIds = idsOf(b.testIds, 20);
    if (mode === "test" && !testIds.length) throw new HttpError(400, "invalid", { message: "Test mode needs testIds." });
    if (b.loadSince !== undefined && (typeof b.loadSince !== "string" || !Number.isFinite(Date.parse(b.loadSince)))) throw new HttpError(400, "invalid", { message: "loadSince must be a date" });
    const cfg = await savePushConfig(deps, { mode, testIds, load: b.load === true, workflows: b.workflows === true, ...(b.loadSince ? { loadSince: new Date(b.loadSince as string).toISOString() } : {}) }, user(req).email ?? user(req).id);
    req.activity = { label: `Sending lead data to the CRM: ${mode}${cfg.load ? ", all leads" : ""}`, details: { mode, testLeads: testIds.length, load: cfg.load, workflows: cfg.workflows } };
    return cfg;
  });
  api.post<{ Body: { on?: unknown } | undefined }>("/crm-push/strict-fill", admin, async (req) => {
    ready();
    const on = req.body?.on;
    if (typeof on !== "boolean") throw new HttpError(400, "invalid", { message: "on must be true or false" });
    req.activity = { label: `Stricter rules for empty CRM fields: ${on ? "on" : "off"}`, details: { on } };
    return saveStrictFill(deps, on, user(req).email ?? user(req).id);
  });
  api.get<{ Querystring: { after?: string; limit?: string } }>("/crm-push/filled", admin, async (req) => {
    if (req.query.after && !/^\w{1,40}$/.test(req.query.after)) throw new HttpError(400, "invalid", { message: "after must be a lead id" });
    return filledReport(deps, req.query.after ?? "", Math.min(200, Math.max(1, Math.trunc(Number(req.query.limit) || 200))));
  });
  api.post<{ Body: { id?: unknown; fields?: unknown; dryRun?: unknown } | undefined }>("/crm-push/take-back", admin, async (req) => {
    ready();
    if (!deps.crm.clearLeadFill) throw new HttpError(409, "not_available", { message: "This CRM cannot do that." });
    const [id] = idsOf([req.body?.id], 1), fields = req.body?.fields, dryRun = req.body?.dryRun !== false;
    if (!Array.isArray(fields) || !fields.length || fields.some((x) => !FIELDS.includes(x as FillKey))) throw new HttpError(400, "invalid", { message: `fields must be some of ${FIELDS.join(", ")}` });
    const r = await takeBack(deps, id!, [...new Set(fields as FillKey[])], { by: user(req).email ?? user(req).id, dryRun });
    if (!dryRun) req.activity = { label: "Took back a value Sales OS had put in the CRM", details: { lead: id, fields: r.cleared.join(", "), status: r.status } };
    return r;
  });
  api.post("/crm-push/run", admin, async () => { ready(); return { run: await crmPushTick(deps), ...(await pushStatus(deps)) }; });
  api.post<{ Body: { id?: unknown } | undefined }>("/crm-push/guard", admin, async (req) => {
    ready();
    const [id] = idsOf([req.body?.id], 1);
    return checkGuard(deps, id!).catch((e: Error) => { if (e.message === "not_a_test_lead") throw new HttpError(409, "not_a_test_lead", { message: "Only a lead in test mode can be used." }); if (e.message === "busy") throw new HttpError(409, "busy", { message: "A run is going on. Try again in a minute." }); throw e; });
  });
}
