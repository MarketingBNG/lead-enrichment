/**
 * Snooze for the rep's Today list. Stored in Sales OS only (kv, one entry per user); Zoho is never written.
 *   GET    /api/today/snoozes        -> { snoozed: { [leadId]: untilIso } }  (expired ones left out)
 *   POST   /api/leads/:id/snooze     -> hide the lead from Today until tomorrow 00:00 India time
 *   DELETE /api/leads/:id/snooze     -> bring it back now
 */
import type { FastifyInstance } from "fastify";
import type { RouteCtx } from "../types.js";
import { loadOwnedRecord, ownerKey, user } from "./access.js";

const IST_MS = 330 * 60_000;
const DAY_MS = 86_400_000;
const MAX_ENTRIES = 500;

/** Start of the next calendar day in India time, as an ISO instant. */
export function tomorrowIst(now: Date): string {
  const ist = now.getTime() + IST_MS;
  return new Date((Math.floor(ist / DAY_MS) + 1) * DAY_MS - IST_MS).toISOString();
}

export function registerToday(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps } = ctx;
  const keyOf = (req: Parameters<typeof user>[0]) => `today:snooze:${ownerKey(user(req))}`;
  const load = async (key: string): Promise<Record<string, string>> => {
    try {
      const raw = await deps.stores.kv.get(key);
      const v = raw ? (JSON.parse(raw) as unknown) : {};
      const now = deps.clock.now().getTime();
      const out: Record<string, string> = {};
      if (v && typeof v === "object") for (const [id, until] of Object.entries(v as Record<string, unknown>)) if (typeof until === "string" && Date.parse(until) > now) out[id] = until;
      return out;
    } catch { return {}; }
  };

  api.get("/today/snoozes", async (req) => ({ snoozed: await load(keyOf(req)) }));

  api.post<{ Params: { id: string } }>("/leads/:id/snooze", async (req) => {
    await loadOwnedRecord(deps, req, { type: "lead", id: req.params.id });
    const key = keyOf(req);
    const map = await load(key);
    const until = tomorrowIst(deps.clock.now());
    map[req.params.id] = until;
    const keep = Object.entries(map).sort((a, b) => b[1].localeCompare(a[1])).slice(0, MAX_ENTRIES);
    await deps.stores.kv.set(key, JSON.stringify(Object.fromEntries(keep)));
    return { leadId: req.params.id, until };
  });

  api.delete<{ Params: { id: string } }>("/leads/:id/snooze", async (req) => {
    const key = keyOf(req);
    const map = await load(key);
    delete map[req.params.id];
    await deps.stores.kv.set(key, JSON.stringify(map));
    return { leadId: req.params.id, until: null };
  });
}
