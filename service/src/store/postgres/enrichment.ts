/** Postgres EnrichmentStore (migrations 004_enrichment.sql, 005_enrichment_dispatch.sql). Semantics match store/memory/enrichment.ts. */
import type pg from "pg";
import type {
  Clock, CreditProvider, EnrichmentProvider, EnrichmentReason, EnrichmentRecord, EnrichmentStatus, EnrichmentStore, IdGen,
} from "../../ports/index.js";
import { iso } from "../shared.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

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

export function createPgEnrichmentStore(pool: pg.Pool, clock: Clock, ids: IdGen): EnrichmentStore {
  const q = (sql: string, params: unknown[] = []) => pool.query(sql, params);
  const now = () => clock.now().toISOString();
  return {
    async createRequest(r) {
      const ins = await q(
        `INSERT INTO enrichments (id, zoho_lead_id, provider, status, request_key, reason, day, requested_by, requested_at)
         VALUES ($1,$2,$3,'requested',$4,$5,$6,$7,$8) ON CONFLICT (request_key) DO NOTHING RETURNING *`,
        [ids.next("enr"), r.zohoLeadId, r.provider, r.requestKey, r.reason, r.day, r.requestedBy ?? null, now()]);
      if (ins.rows[0]) return { record: toRecord(ins.rows[0]), created: true };
      const ex = await q("SELECT * FROM enrichments WHERE request_key=$1", [r.requestKey]);
      return { record: toRecord(ex.rows[0]), created: false };
    },
    async get(id) { const r = await q("SELECT * FROM enrichments WHERE id=$1", [id]); return r.rows[0] ? toRecord(r.rows[0]) : null; },
    async byRequestKey(key) { const r = await q("SELECT * FROM enrichments WHERE request_key=$1", [key]); return r.rows[0] ? toRecord(r.rows[0]) : null; },
    async complete(id, c) {
      const r = await q(
        `UPDATE enrichments SET status=$2, data=COALESCE($3::jsonb, data), error=COALESCE($4, error), completed_at=$5
         WHERE id=$1 AND status='requested' RETURNING *`,
        [id, c.status, c.data === undefined ? null : JSON.stringify(c.data), c.error ?? null, now()]);
      return r.rows[0] ? toRecord(r.rows[0]) : null;
    },
    async forLead(leadId, limit = 50) {
      const r = await q("SELECT * FROM enrichments WHERE zoho_lead_id=$1 ORDER BY requested_at DESC, id DESC LIMIT $2", [leadId, limit]);
      return r.rows.map(toRecord);
    },
    async forLeads(leadIds) {
      const out: Record<string, EnrichmentRecord[]> = {};
      if (leadIds.length === 0) return out;
      const r = await q("SELECT * FROM enrichments WHERE zoho_lead_id = ANY($1) ORDER BY requested_at DESC, id DESC", [leadIds]);
      for (const row of r.rows) { const e = toRecord(row); (out[e.zohoLeadId] ??= []).push(e); }
      return out;
    },
    async reserveCredit(provider, day, bucket, cap) {
      if (cap <= 0) return false;
      // Atomic check-and-increment: the conditional upsert never lets `used` exceed cap, even under concurrency.
      const r = await q(
        `INSERT INTO enrichment_credits (provider, day, bucket, used) VALUES ($1,$2,$3,1)
         ON CONFLICT (provider, day, bucket) DO UPDATE SET used = enrichment_credits.used + 1
         WHERE enrichment_credits.used < $4 RETURNING used`,
        [provider, day, bucket, cap]);
      return r.rowCount === 1;
    },
    async releaseCredit(provider, day, bucket) {
      await q("UPDATE enrichment_credits SET used = GREATEST(used - 1, 0) WHERE provider=$1 AND day=$2 AND bucket=$3", [provider, day, bucket]);
    },
    async creditsUsed(day) {
      const r = await q("SELECT provider, bucket, used FROM enrichment_credits WHERE day=$1", [day]);
      return r.rows.map((x: Row) => ({ provider: x.provider as CreditProvider, bucket: x.bucket as EnrichmentReason, used: Number(x.used) }));
    },
    async creditsUsedInRange(from, to) {
      const r = await q("SELECT provider, SUM(used)::int AS used FROM enrichment_credits WHERE day >= $1 AND day < $2 GROUP BY provider", [from, to]);
      return r.rows.map((x: Row) => ({ provider: x.provider as CreditProvider, used: Number(x.used) }));
    },
    async markDispatched(id) {
      const r = await q("UPDATE enrichments SET dispatched_at=$2 WHERE id=$1 AND status='requested' AND dispatched_at IS NULL", [id, now()]);
      return r.rowCount === 1;
    },
    async clearDispatched(id) { await q("UPDATE enrichments SET dispatched_at=NULL WHERE id=$1", [id]); },
    async countRequestedBy(by, day, reason) {
      const r = await q("SELECT provider, count(*)::int AS n FROM enrichments WHERE requested_by=$1 AND day=$2 AND reason=$3 GROUP BY provider", [by, day, reason]);
      const out: Partial<Record<EnrichmentProvider, number>> = {};
      for (const x of r.rows as Row[]) out[x.provider as EnrichmentProvider] = Number(x.n);
      return out;
    },
    async leadsEnrichedInRange(fromIso, toIso) {
      const r = await q("SELECT count(DISTINCT zoho_lead_id)::int AS n FROM enrichments WHERE status='done' AND completed_at >= $1 AND completed_at < $2", [fromIso, toIso]);
      return Number((r.rows[0] as Row | undefined)?.n ?? 0);
    },
    async countByStatus() {
      const out: Record<EnrichmentStatus, number> = { requested: 0, done: 0, not_found: 0, failed: 0 };
      const r = await q("SELECT status, count(*)::int AS n FROM enrichments GROUP BY status");
      for (const x of r.rows as Row[]) out[x.status as EnrichmentStatus] = Number(x.n);
      return out;
    },
  };
}
