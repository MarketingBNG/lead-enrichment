/** GET /api/briefs/:type/:id: pre-call brief (cached by the brief service; ?refresh=1 regenerates). */
import type { FastifyInstance } from "fastify";
import type { RouteCtx } from "../types.js";
import { HttpError } from "../types.js";
import { loadOwnedRecord, parseRecordType, user } from "./access.js";

/** Regenerating a brief is a paid AI call. Per-record cooldown and per-user daily cap (override via env for ops). */
export const BRIEF_REFRESH_COOLDOWN_MS = Number(process.env.BRIEF_REFRESH_COOLDOWN_MS ?? 5 * 60_000);
export const BRIEF_REFRESH_DAILY_CAP = Number(process.env.BRIEF_REFRESH_DAILY_CAP ?? 30);

export function registerBriefs(api: FastifyInstance, ctx: RouteCtx): void {
  api.get<{ Params: { type: string; id: string }; Querystring: { refresh?: string } }>("/briefs/:type/:id", async (req) => {
    const ref = { type: parseRecordType(req.params.type), id: req.params.id };
    await loadOwnedRecord(ctx.deps, req, ref);
    let refresh = req.query.refresh === "1" || req.query.refresh === "true";
    if (refresh) {
      const kv = ctx.deps.stores.kv;
      const now = ctx.deps.clock.now();
      const recKey = `briefrefresh:rec:${ref.type}:${ref.id}`;
      const last = Number(await kv.get(recKey)) || 0;
      if (last && now.getTime() - last < BRIEF_REFRESH_COOLDOWN_MS) refresh = false; // refreshed moments ago: serve the cached brief, no AI call
      else {
        const dayKey = `briefrefresh:user:${user(req).id}:${now.toISOString().slice(0, 10)}`;
        const used = Number(await kv.get(dayKey)) || 0;
        if (used >= BRIEF_REFRESH_DAILY_CAP) throw new HttpError(429, "too_many_refreshes", { error: "too_many_refreshes", message: `Brief refresh limit reached for today (${BRIEF_REFRESH_DAILY_CAP}). The saved brief is still available.` });
        await kv.set(dayKey, String(used + 1));
        await kv.set(recKey, String(now.getTime()));
      }
    }
    return (await ctx.services()).buildPreCallBrief(ctx.deps, ref, { refresh });
  });
}
