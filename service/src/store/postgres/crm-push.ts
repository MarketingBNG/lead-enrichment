/** Postgres CrmPushStore (table crm_push). Semantics match store/memory/crm-push.ts. */
import { CRM_PUSH_STUCK, type CrmPushRow, type CrmPushStore } from "../../ports/index.js";
import { raw, type Db, type Row } from "./pool.js";

const iso = (v: unknown): string | undefined => (v ? new Date(v as string).toISOString() : undefined);
const toRow = (r: Row): CrmPushRow => {
  const o: CrmPushRow = { leadId: String(r.lead_id), fails: Number(r.fails), filled: (r.filled ?? {}) as CrmPushRow["filled"] };
  const put = (k: "dirtyAt" | "nextTryAt" | "pushedAt" | "startedAt" | "crmModifiedAt" | "savedActivityAt" | "savedModifiedAt" | "readyAt", v: unknown) => { const s = iso(v); if (s) o[k] = s; };
  put("dirtyAt", r.dirty_at); put("nextTryAt", r.next_try_at); put("pushedAt", r.pushed_at); put("startedAt", r.started_at);
  put("crmModifiedAt", r.crm_modified_at); put("savedActivityAt", r.saved_activity_at); put("readyAt", r.ready_at); put("savedModifiedAt", r.saved_modified_at);
  if (r.error) o.error = String(r.error);
  if (r.hash) o.hash = String(r.hash);
  if (r.filling) o.filling = r.filling as CrmPushRow["filling"] & object;
  return o;
};

export function createPgCrmPushStore(db: Db): CrmPushStore {
  const { rows, exec } = raw(db);
  return {
    async mark(ids, at) {
      const list = [...new Set(ids)];
      if (!list.length) return;
      await exec(`INSERT INTO crm_push (lead_id, dirty_at) SELECT x, $2::timestamptz FROM unnest($1::text[]) AS x
        ON CONFLICT (lead_id) DO UPDATE SET dirty_at = GREATEST(crm_push.dirty_at, EXCLUDED.dirty_at)`, list, at);
    },
    async due(now, limit) {
      return (await rows(`SELECT * FROM crm_push WHERE dirty_at IS NOT NULL AND (next_try_at IS NULL OR next_try_at <= $1::timestamptz)
        ORDER BY fails ASC, dirty_at DESC, lead_id COLLATE "C" ASC LIMIT $2`, now, Math.max(0, Math.trunc(limit)))).map(toRow);
    },
    async get(ids) { return ids.length ? (await rows(`SELECT * FROM crm_push WHERE lead_id = ANY($1::text[])`, ids)).map(toRow) : []; },
    async filled(after, limit) {
      return (await rows(`SELECT * FROM crm_push WHERE filled <> '{}'::jsonb AND lead_id COLLATE "C" > $1 ORDER BY lead_id COLLATE "C" ASC LIMIT $2`, after, Math.max(0, Math.trunc(limit)))).map(toRow);
    },
    async save(r, sentUpTo) {
      await exec(`INSERT INTO crm_push (lead_id, next_try_at, fails, error, hash, pushed_at, started_at, crm_modified_at, saved_activity_at, ready_at, filled, saved_modified_at, filling)
        VALUES ($1, $2::timestamptz, $3::int, $4, $5, $6::timestamptz, $7::timestamptz, $8::timestamptz, $9::timestamptz, $10::timestamptz, $11::jsonb, $13::timestamptz, $14::jsonb)
        ON CONFLICT (lead_id) DO UPDATE SET next_try_at = EXCLUDED.next_try_at, fails = EXCLUDED.fails, error = EXCLUDED.error, hash = EXCLUDED.hash,
          pushed_at = EXCLUDED.pushed_at, started_at = EXCLUDED.started_at, crm_modified_at = EXCLUDED.crm_modified_at,
          saved_activity_at = EXCLUDED.saved_activity_at, ready_at = EXCLUDED.ready_at, filled = EXCLUDED.filled, saved_modified_at = EXCLUDED.saved_modified_at, filling = EXCLUDED.filling,
          dirty_at = CASE WHEN $12::timestamptz IS NOT NULL AND crm_push.dirty_at <= $12::timestamptz THEN NULL ELSE crm_push.dirty_at END`,
        r.leadId, r.nextTryAt ?? null, r.fails, r.error ?? null, r.hash ?? null, r.pushedAt ?? null, r.startedAt ?? null, r.crmModifiedAt ?? null,
        r.savedActivityAt ?? null, r.readyAt ?? null, JSON.stringify(r.filled), sentUpTo ?? null, r.savedModifiedAt ?? null, r.filling ? JSON.stringify(r.filling) : null);
    },
    async stats() {
      const c = (await rows(`SELECT count(*) FILTER (WHERE dirty_at IS NOT NULL)::int AS waiting, count(*) FILTER (WHERE pushed_at IS NOT NULL)::int AS sent,
        count(*) FILTER (WHERE dirty_at IS NOT NULL AND fails > 0)::int AS failing, count(*) FILTER (WHERE dirty_at IS NOT NULL AND fails >= $1::int)::int AS stuck, min(dirty_at) AS oldest FROM crm_push`, CRM_PUSH_STUCK))[0]!;
      const e = await rows(`SELECT lead_id, error FROM crm_push WHERE dirty_at IS NOT NULL AND error IS NOT NULL LIMIT 10`);
      return { waiting: Number(c.waiting), sent: Number(c.sent), failing: Number(c.failing), stuck: Number(c.stuck), oldestWaiting: iso(c.oldest) ?? null, errors: e.map((x) => ({ leadId: String(x.lead_id), error: String(x.error) })) };
    },
  };
}
