/** Postgres StatusLogStore (table lead_status_changes). Semantics match store/memory/status-log.ts. */
import type { StatusChange, StatusLogStore } from "../../ports/index.js";
import { raw, type Db, type Row } from "./pool.js";

const toChange = (r: Row): StatusChange => ({
  leadId: String(r.lead_id), from: (r.from_status as string | null) ?? null, to: (r.to_status as string | null) ?? null,
  changedAt: new Date(r.changed_at as string).toISOString(), detectedAt: new Date(r.detected_at as string).toISOString(),
  ownerId: (r.owner_id as string | null) ?? null, ...(r.lead_name ? { leadName: String(r.lead_name) } : {}),
});

export function createPgStatusLogStore(db: Db): StatusLogStore {
  const { rows, exec } = raw(db);
  return {
    async append(changes) {
      if (!changes.length) return;
      // Idempotent: the same change seen twice (overlapping reads, two instances) is stored once.
      await exec(
        `INSERT INTO lead_status_changes (lead_id, from_status, to_status, changed_at, detected_at, owner_id, lead_name)
         SELECT e->>'leadId', e->>'from', e->>'to', (e->>'changedAt')::timestamptz, (e->>'detectedAt')::timestamptz, e->>'ownerId', e->>'leadName'
           FROM jsonb_array_elements($1::jsonb) AS e
         ON CONFLICT DO NOTHING`, JSON.stringify(changes));
    },
    async forLead(leadId, limit = 50) {
      return (await rows<Row>("SELECT * FROM lead_status_changes WHERE lead_id = $1 ORDER BY changed_at DESC, id DESC LIMIT $2", leadId, Math.max(1, Math.trunc(limit)))).map(toChange);
    },
    async firstAt() {
      const r = (await rows<Row>("SELECT min(changed_at) AS m FROM lead_status_changes"))[0];
      return r?.m ? new Date(r.m as string).toISOString() : null;
    },
    async between(fromIso, toIso, limit = 5000) {
      return (await rows<Row>("SELECT * FROM lead_status_changes WHERE changed_at >= $1::timestamptz AND changed_at < $2::timestamptz ORDER BY changed_at DESC, id DESC LIMIT $3",
        fromIso, toIso, Math.max(1, Math.trunc(limit)))).map(toChange);
    },
  };
}
