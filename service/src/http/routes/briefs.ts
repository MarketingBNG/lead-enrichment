/** GET /api/briefs/:type/:id: pre-call brief (cached by the brief service; ?refresh=1 regenerates). */
import type { FastifyInstance } from "fastify";
import type { RouteCtx } from "../types.js";
import { loadOwnedRecord, parseRecordType } from "./access.js";

export function registerBriefs(api: FastifyInstance, ctx: RouteCtx): void {
  api.get<{ Params: { type: string; id: string }; Querystring: { refresh?: string } }>("/briefs/:type/:id", async (req) => {
    const ref = { type: parseRecordType(req.params.type), id: req.params.id };
    await loadOwnedRecord(ctx.deps, req, ref);
    const refresh = req.query.refresh === "1" || req.query.refresh === "true";
    return (await ctx.services()).buildPreCallBrief(ctx.deps, ref, { refresh });
  });
}
