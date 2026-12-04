/** Activity log: who did what, when (managers and ops admins). The log is written by services/activity.ts. */
import type { FastifyInstance } from "fastify";
import type { ActivityEntry, ActivityQuery, ActorType } from "../../ports/index.js";
import { requireRole } from "../auth.js";
import { captureActivityError, leadNamesOf } from "../../services/activity.js";
import { HttpError, type RouteCtx } from "../types.js";

const TYPES: ActorType[] = ["user", "api_key", "system", "webhook"];
const DAY_MS = 86_400_000;
/** A filter value without NUL characters (Postgres refuses them; rows never contain them). */
const clean = (v: unknown) => String(v).replace(/\u0000/g, "");

function isoParam(name: string, v: string | undefined): string | undefined {
  if (v === undefined || v === "") return undefined;
  const t = Date.parse(v);
  if (!Number.isFinite(t)) throw new HttpError(400, "invalid", { message: `${name} is not a valid date` });
  return new Date(t).toISOString();
}

function intParam(name: string, v: string | undefined, min: number, max: number, dflt: number): number {
  if (v === undefined || v === "") return dflt;
  const n = Number(v);
  if (!Number.isInteger(n)) throw new HttpError(400, "invalid", { message: `${name} must be a whole number` });
  return Math.min(max, Math.max(min, n));
}

export function registerActivity(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps } = ctx;
  const mgr = { preHandler: requireRole("manager", "ops_admin") };
  const store = () => {
    if (!deps.stores.activity) throw new HttpError(501, "activity_not_configured", { message: "The activity log is not set up on this server" });
    return deps.stores.activity;
  };

  // The activity log keeps what a failed write answered (the hook in services/activity.ts writes it into the row).
  api.addHook("onSend", async (req, reply, payload) => { captureActivityError(req, reply, payload); return payload; });

  /** Rows about a lead that have no name get it from the lead mirror (one lookup per page, best effort). */
  async function fillLeadNames(items: ActivityEntry[]): Promise<void> {
    const missing = [...new Set(items.filter((i) => i.recordType === "lead" && i.recordId && !i.recordName).map((i) => i.recordId!))];
    if (!missing.length) return;
    const names = await leadNamesOf(deps, missing);
    for (const i of items) if (i.recordType === "lead" && i.recordId && !i.recordName) i.recordName = names.get(i.recordId) ?? null;
  }

  api.get<{ Querystring: { from?: string; to?: string; actor?: string; type?: string; action?: string; lead?: string; q?: string; failed?: string; before?: string; limit?: string } }>("/activity", mgr, async (req) => {
    const q = req.query;
    if (q.type !== undefined && q.type !== "" && !TYPES.includes(q.type as ActorType)) throw new HttpError(400, "invalid", { message: "type must be user, api_key, system or webhook" });
    if (q.before !== undefined && q.before !== "" && !/^\d{1,18}$/.test(q.before)) throw new HttpError(400, "invalid", { message: "before is not a valid cursor" });
    const from = isoParam("from", q.from), to = isoParam("to", q.to);
    const query: ActivityQuery = {
      ...(from ? { from } : {}), ...(to ? { to } : {}),
      ...(q.actor ? { actor: clean(q.actor).slice(0, 200) } : {}),
      ...(q.type ? { type: q.type as ActorType } : {}),
      ...(q.action ? { action: clean(q.action).slice(0, 100) } : {}),
      ...(q.lead ? { lead: clean(q.lead).slice(0, 200) } : {}),
      ...(clean(q.q ?? "").trim() ? { q: clean(q.q ?? "").trim().slice(0, 100) } : {}),
      ...(q.failed === "1" || q.failed === "true" ? { failed: true } : {}),
      ...(q.before ? { before: q.before } : {}),
      limit: intParam("limit", q.limit, 1, 200, 50),
    };
    const r = await store().list(query);
    await fillLeadNames(r.items);
    return r;
  });

  /** Who appears in the log (for the person filter). */
  api.get<{ Querystring: { days?: string } }>("/activity/people", mgr, async (req) => {
    const days = intParam("days", req.query.days, 1, 400, 90);
    return { people: await store().people(new Date(deps.clock.now().getTime() - days * DAY_MS).toISOString()) };
  });

  /** One lead's activity: the log rows about it, merged with the Zoho status changes Sales OS saw. Newest first. */
  api.get<{ Params: { id: string }; Querystring: { limit?: string } }>("/leads/:id/activity", mgr, async (req) => {
    const id = req.params.id;
    const limit = intParam("limit", req.query.limit, 1, 200, 100);
    const [logged, zoho] = await Promise.all([
      store().list({ lead: id, limit }),
      (deps.stores.statusLog?.forLead(id, limit) ?? Promise.resolve([])).catch(() => []),
    ]);
    const fromZoho: ActivityEntry[] = zoho.map((c) => ({
      id: `zoho-status:${id}:${c.changedAt}:${c.from ?? ""}:${c.to ?? ""}`, at: c.changedAt, actorType: "webhook", actorId: "zoho", actorName: "Zoho", role: null,
      action: "zoho.status", label: `Status in Zoho: ${c.from ?? "none"} -> ${c.to ?? "none"}`,
      recordType: "lead", recordId: id, recordName: c.leadName ?? null, method: null, route: null, status: null, ok: true, ms: null,
      details: { detectedAt: c.detectedAt, ownerId: c.ownerId },
    }));
    const items = [...logged.items, ...fromZoho].sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
    await fillLeadNames(items);
    return { items };
  });

  /** The console calls this just before signing out, so "Signed out" is in the log (the hook writes the row). */
  api.post("/activity/sign-out", async () => ({ ok: true }));
}
