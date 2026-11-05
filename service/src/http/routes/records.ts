/** GET /api/records/:type/:id: canonical record plus its audit trail. */
import type { FastifyInstance } from "fastify";
import type { RouteCtx } from "../types.js";
import { loadOwnedRecord, parseRecordType } from "./access.js";

export function registerRecords(api: FastifyInstance, ctx: RouteCtx): void {
  api.get<{ Params: { type: string; id: string } }>("/records/:type/:id", async (req) => {
    const ref = { type: parseRecordType(req.params.type), id: req.params.id };
    const rec = await loadOwnedRecord(ctx.deps, req, ref);
    const audit = await ctx.deps.stores.audit.forRecord(ref, 100);
    return { ...rec, type: ref.type, audit };
  });
}
