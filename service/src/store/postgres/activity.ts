/** Postgres ActivityStore (table activity_log). Semantics match store/memory/activity.ts. */
import type { ActivityEntry, ActivityQuery, ActivityStore } from "../../ports/index.js";
import { raw, type Db, type Row } from "./pool.js";

const LIMIT_MAX = 200, LIMIT_DEFAULT = 50;

const toEntry = (r: Row): ActivityEntry => ({
  id: String(r.id), at: new Date(r.at as string).toISOString(), actorType: r.actor_type as ActivityEntry["actorType"], actorId: String(r.actor_id),
  actorName: (r.actor_name as string | null) ?? null, role: (r.role as string | null) ?? null, action: String(r.action), label: String(r.label),
  recordType: (r.record_type as string | null) ?? null, recordId: (r.record_id as string | null) ?? null, recordName: (r.record_name as string | null) ?? null,
  method: (r.method as string | null) ?? null, route: (r.route as string | null) ?? null, status: r.status == null ? null : Number(r.status),
  ok: r.ok !== false, ms: r.ms == null ? null : Number(r.ms), details: (r.details as Record<string, unknown> | null) ?? null,
});

/** Escapes LIKE wildcards (backslash is the escape character). */
const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => "\\" + c);

export function createPgActivityStore(db: Db): ActivityStore {
  const { rows, exec } = raw(db);
  return {
    async append(entries) {
      if (!entries.length) return;
      // In the order given (WITH ORDINALITY), so seq follows it. The same id twice is stored once.
      await exec(
        `INSERT INTO activity_log (id, at, actor_type, actor_id, actor_name, role, action, label, record_type, record_id, record_name, method, route, status, ok, ms, details)
         SELECT e->>'id', (e->>'at')::timestamptz, e->>'actorType', e->>'actorId', e->>'actorName', e->>'role', e->>'action', e->>'label',
                e->>'recordType', e->>'recordId', e->>'recordName', e->>'method', e->>'route', (e->>'status')::int, COALESCE((e->>'ok')::boolean, true), (e->>'ms')::int,
                CASE WHEN jsonb_typeof(e->'details') = 'object' THEN e->'details' ELSE NULL END
           FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS t(e, n)
          ORDER BY n
         ON CONFLICT (id) DO NOTHING`, JSON.stringify(entries));
    },
    async list(q: ActivityQuery) {
      const limit = Math.min(LIMIT_MAX, Math.max(1, Math.trunc(q.limit ?? LIMIT_DEFAULT)));
      const where: string[] = [], p: unknown[] = [];
      const add = (sql: string, v: unknown) => { p.push(v); where.push(sql.replace("?", `$${p.length}`)); };
      if (q.before !== undefined) add("seq < ?::bigint", q.before);
      if (q.from) add("at >= ?::timestamptz", q.from);
      if (q.to) add("at <= ?::timestamptz", q.to);
      if (q.actor) add("actor_id = ?", q.actor);
      if (q.type) add("actor_type = ?", q.type);
      if (q.action) add("action LIKE ? ESCAPE '\\'", likeEscape(q.action) + "%");
      if (q.lead) add("record_id = ?", q.lead);
      if (q.failed) where.push("ok = false");
      if (q.q?.trim()) {
        p.push("%" + likeEscape(q.q.trim()) + "%");
        const n = `$${p.length}`;
        where.push(`(label ILIKE ${n} ESCAPE '\\' OR record_name ILIKE ${n} ESCAPE '\\' OR actor_name ILIKE ${n} ESCAPE '\\' OR actor_id ILIKE ${n} ESCAPE '\\')`);
      }
      p.push(limit + 1);
      const r = await rows<Row>(`SELECT * FROM activity_log ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY seq DESC LIMIT $${p.length}`, ...p);
      const page = r.slice(0, limit);
      return { items: page.map(toEntry), next: r.length > limit ? String(page[page.length - 1]!.seq) : null };
    },
    async people(sinceIso) {
      const r = await rows<Row>(
        `SELECT actor_type, actor_id, (array_agg(actor_name ORDER BY seq DESC) FILTER (WHERE actor_name IS NOT NULL))[1] AS actor_name, count(*)::int AS n
           FROM activity_log WHERE at >= $1::timestamptz GROUP BY actor_type, actor_id ORDER BY n DESC, actor_id`, sinceIso);
      return r.map((x) => ({ actorType: x.actor_type as ActivityEntry["actorType"], actorId: String(x.actor_id), actorName: (x.actor_name as string | null) ?? null, count: Number(x.n) }));
    },
    async lastAt(actorId, action) {
      const r = (await rows<Row>(`SELECT max(at) AS m FROM activity_log WHERE actor_id = $1${action ? " AND action = $2" : ""}`, ...(action ? [actorId, action] : [actorId])))[0];
      return r?.m ? new Date(r.m as string).toISOString() : null;
    },
    async prune(beforeIso) {
      return Number(await exec("DELETE FROM activity_log WHERE at < $1::timestamptz", beforeIso));
    },
  };
}
