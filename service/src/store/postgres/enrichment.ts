/** Postgres EnrichmentStore on Prisma. Semantics match store/memory/enrichment.ts. */
import type {
  Clock, CreditProvider, EnrichmentProvider, EnrichmentReason, EnrichmentRecord, EnrichmentStatus, EnrichmentStore, IdGen,
} from "../../ports/index.js";
import { iso } from "../shared.js";
import { dataHasContact } from "../../enrichment/profile.js";
import type { EnrichmentData } from "../../ports/index.js";
import { j, raw, type Db, type Row } from "./pool.js";

function toRecord(r: Row): EnrichmentRecord {
  const e: EnrichmentRecord = {
    id: r.id, zohoLeadId: r.zoho_lead_id, provider: r.provider, status: r.status, requestKey: r.request_key,
    reason: r.reason, day: typeof r.day === "string" ? r.day : iso(r.day).slice(0, 10), requestedAt: iso(r.requested_at),
  };
  if (r.requested_by != null) e.requestedBy = r.requested_by;
  if (r.data != null) e.data = r.data;
  if (r.completed_at != null) e.completedAt = iso(r.completed_at);
  if (r.error != null) e.error = r.error;
  if (r.dispatched_at != null) e.dispatchedAt = iso(r.dispatched_at);
  return e;
}

export function createPgEnrichmentStore(db: Db, clock: Clock, ids: IdGen): EnrichmentStore {
  const { rows, exec } = raw(db);
  const now = () => clock.now();
  const order = [{ requested_at: "desc" as const }, { id: "desc" as const }];
  return {
    async createRequest(r) {
      // Idempotent on request_key: never updates an existing request.
      const ins = await rows(
        `INSERT INTO enrichments (id, zoho_lead_id, provider, status, request_key, reason, day, requested_by, requested_at)
         VALUES ($1,$2,$3,'requested',$4,$5,$6,$7,$8::timestamptz) ON CONFLICT (request_key) DO NOTHING RETURNING *`,
        ids.next("enr"), r.zohoLeadId, r.provider, r.requestKey, r.reason, r.day, r.requestedBy ?? null, now().toISOString());
      if (ins[0]) return { record: toRecord(ins[0]), created: true };
      return { record: toRecord((await db.enrichments.findUnique({ where: { request_key: r.requestKey } }))!), created: false };
    },
    async get(id) { const r = await db.enrichments.findUnique({ where: { id } }); return r ? toRecord(r) : null; },
    async byRequestKey(key) { const r = await db.enrichments.findUnique({ where: { request_key: key } }); return r ? toRecord(r) : null; },
    async complete(id, c) {
      // Compare-and-set: only a still-requested record completes.
      const u = await db.enrichments.updateMany({
        where: { id, status: "requested" },
        data: { status: c.status, completed_at: now(), ...(c.data !== undefined ? { data: j(c.data) } : {}), ...(c.error != null ? { error: c.error } : {}) },
      });
      if (u.count !== 1) return null;
      const r = await db.enrichments.findUnique({ where: { id } });
      return r ? toRecord(r) : null;
    },
    async forLead(leadId, limit = 50) {
      return (await db.enrichments.findMany({ where: { zoho_lead_id: leadId }, orderBy: order, take: limit })).map(toRecord);
    },
    async forLeads(leadIds, opts) {
      const out: Record<string, EnrichmentRecord[]> = {};
      if (leadIds.length === 0) return out;
      if (opts?.slim) {
        // Counting many leads: the provider's raw payload stays out of data; ids as one jsonb list (no bind-parameter limit).
        const got = await rows(
          `SELECT id, zoho_lead_id, provider, status, request_key, reason, day, requested_by, (data - 'raw') AS data, requested_at, completed_at, error, dispatched_at
             FROM enrichments WHERE zoho_lead_id = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb))) ORDER BY requested_at DESC, id DESC`, JSON.stringify(leadIds));
        for (const row of got) { const e = toRecord(row); (out[e.zohoLeadId] ??= []).push(e); }
        return out;
      }
      for (const row of await db.enrichments.findMany({ where: { zoho_lead_id: { in: leadIds } }, orderBy: order })) {
        const e = toRecord(row); (out[e.zohoLeadId] ??= []).push(e);
      }
      return out;
    },
    async reserveCredit(provider, day, bucket, cap) {
      if (cap <= 0) return false;
      // Atomic check-and-increment: the conditional upsert never lets `used` exceed cap, even under concurrency.
      return (await exec(
        `INSERT INTO enrichment_credits (provider, day, bucket, used) VALUES ($1,$2,$3,1)
         ON CONFLICT (provider, day, bucket) DO UPDATE SET used = enrichment_credits.used + 1
         WHERE enrichment_credits.used < $4`, provider, day, bucket, cap)) === 1;
    },
    async releaseCredit(provider, day, bucket) {
      await db.enrichment_credits.updateMany({ where: { provider, day, bucket, used: { gt: 0 } }, data: { used: { decrement: 1 } } });
    },
    async creditsUsed(day) {
      const r = await db.enrichment_credits.findMany({ where: { day }, select: { provider: true, bucket: true, used: true } });
      return r.map((x) => ({ provider: x.provider as CreditProvider, bucket: x.bucket as EnrichmentReason, used: x.used }));
    },
    async creditsUsedInRange(from, to) {
      const r = await db.enrichment_credits.groupBy({ by: ["provider"], where: { day: { gte: from, lt: to } }, _sum: { used: true } });
      return r.map((x) => ({ provider: x.provider as CreditProvider, used: x._sum.used ?? 0 }));
    },
    async markDispatched(id) {
      // Compare-and-set: the guard that stops a paid call being made twice.
      return (await db.enrichments.updateMany({ where: { id, status: "requested", dispatched_at: null }, data: { dispatched_at: now() } })).count === 1;
    },
    async clearDispatched(id) { await db.enrichments.updateMany({ where: { id }, data: { dispatched_at: null } }); },
    async countRequestedBy(by, day, reason) {
      const r = await db.enrichments.groupBy({ by: ["provider"], where: { requested_by: by, day, reason }, _count: { _all: true } });
      const out: Partial<Record<EnrichmentProvider, number>> = {};
      for (const x of r) out[x.provider as EnrichmentProvider] = x._count._all;
      return out;
    },
    async leadsEnrichedInRange(fromIso, toIso) {
      // Only runs that gave an email or phone count as "contacts found" (a done run with nothing to call is not).
      const r = await db.enrichments.findMany({
        where: { status: "done", completed_at: { gte: new Date(fromIso), lt: new Date(toIso) } }, select: { zoho_lead_id: true, data: true },
      });
      return new Set(r.filter((x) => dataHasContact(x.data as Partial<EnrichmentData> | null)).map((x) => x.zoho_lead_id)).size;
    },
    async countByStatus() {
      const out: Record<EnrichmentStatus, number> = { requested: 0, done: 0, not_found: 0, failed: 0 };
      for (const x of await db.enrichments.groupBy({ by: ["status"], _count: { _all: true } })) out[x.status as EnrichmentStatus] = x._count._all;
      return out;
    },
  };
}
