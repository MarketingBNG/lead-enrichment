/** Postgres LeadMirrorStore (table zoho_leads). Semantics match store/memory/lead-mirror.ts. Raw SQL: jsonb operators and ON CONFLICT. */
import type { LeadMirrorQuery, LeadMirrorStore, ListedLead } from "../../ports/index.js";
import { mirrorColumns, searchWords } from "../lead-mirror-shared.js";
import { raw, type Db, type Row } from "./pool.js";

/** One upsert statement per this many leads (a jsonb array parameter). */
const UPSERT_BATCH = 500;
const fresh = "(zoho_leads.modified_at IS NULL OR EXCLUDED.modified_at IS NULL OR EXCLUDED.modified_at >= zoho_leads.modified_at)";
const keep = (col: string) => `${col} = CASE WHEN ${fresh} THEN EXCLUDED.${col} ELSE zoho_leads.${col} END`;

export function createPgLeadMirrorStore(db: Db): LeadMirrorStore {
  const { rows, exec } = raw(db);
  return {
    async upsertMany(leads, syncedAt) {
      // One row per id per statement (ON CONFLICT cannot touch a row twice); the later entry wins, like the memory store.
      const byId = new Map<string, ListedLead>();
      for (const l of leads) byId.set(l.id, l);
      const all = [...byId.values()];
      for (let i = 0; i < all.length; i += UPSERT_BATCH) {
        const payload = all.slice(i, i + UPSERT_BATCH).map((l) => {
          const c = mirrorColumns(l);
          return { id: c.id, data: l, created_at: c.createdAt, modified_at: c.modifiedAt, status: c.status, owner_id: c.ownerId, search: c.search, converted: c.converted };
        });
        await exec(
          `INSERT INTO zoho_leads (id, data, created_at, modified_at, status, owner_id, search, converted, synced_at)
           SELECT e->>'id', e->'data', (e->>'created_at')::timestamptz, (e->>'modified_at')::timestamptz, e->>'status', e->>'owner_id',
                  e->>'search', (e->>'converted')::boolean, $2::timestamptz
             FROM jsonb_array_elements($1::jsonb) AS e
           ON CONFLICT (id) DO UPDATE SET ${["data", "created_at", "modified_at", "status", "owner_id", "search", "converted"].map(keep).join(", ")},
             synced_at = GREATEST(zoho_leads.synced_at, EXCLUDED.synced_at)`,
          JSON.stringify(payload), syncedAt);
      }
      return leads.length;
    },

    async setStatus(ids, status) {
      if (!ids.length) return 0;
      return exec(
        `UPDATE zoho_leads SET status = $2::text,
                data = CASE WHEN $2::text IS NULL THEN data - 'rawStatus' ELSE jsonb_set(data, '{rawStatus}', to_jsonb($2::text)) END
          WHERE id = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))`, JSON.stringify(ids), status);
    },

    async query(o: LeadMirrorQuery) {
      const args: unknown[] = [];
      const p = (v: unknown, cast = "") => { args.push(v); return `$${args.length}${cast}`; };
      const list = (v: string[]) => `ARRAY(SELECT jsonb_array_elements_text(${p(JSON.stringify(v), "::jsonb")}))`;
      const where: string[] = [];
      if (o.status) where.push(o.status === "-" ? "status IS NULL" : `status = ${p(o.status)}`);
      if (o.excludeStatuses?.length) where.push(`(status IS NULL OR status <> ALL(${list(o.excludeStatuses)}))`);
      if (o.includeStatuses?.length) where.push(`(status IS NULL OR status = ANY(${list(o.includeStatuses)}))`);
      if (o.excludeConverted) where.push("converted = false");
      if (o.onlyConverted) where.push("converted = true");
      if (o.leadSource) where.push(o.leadSource === "-" ? "coalesce(data->>'leadSource', '') = ''" : `data->>'leadSource' = ${p(o.leadSource)}`);
      if (o.ownerId) where.push(`owner_id = ${p(o.ownerId)}`);
      if (o.ownerIds) where.push(`owner_id = ANY(${list(o.ownerIds)})`);
      if (o.dealIds) where.push(`data->>'dealId' = ANY(${list(o.dealIds)})`);
      if (o.ids) where.push(`id = ANY(${list(o.ids)})`);
      if (o.createdAfter) where.push(`created_at > ${p(new Date(o.createdAfter).toISOString(), "::timestamptz")}`);
      if (o.createdBefore) where.push(`created_at < ${p(new Date(o.createdBefore).toISOString(), "::timestamptz")}`);
      if (o.modifiedAfter) where.push(`modified_at > ${p(new Date(o.modifiedAfter).toISOString(), "::timestamptz")}`);
      const words = searchWords(o.search);
      // The fields are joined with SEARCH_SEP, which the term never contains: a term matches inside one field, never across two.
      for (const w of words) where.push(`strpos(search, ${p(w)}) > 0`);
      const dir = o.order === "created_asc" || o.order === "modified_asc" ? "ASC" : "DESC";
      const col = o.order === "modified_asc" ? "modified_at" : "created_at";
      const offset = Math.max(parseInt(o.cursor ?? "0", 10) || 0, 0); // an integer: it is written into the SQL text
      const limit = Math.max(Math.trunc(o.limit) || 1, 1);
      const data = o.omit?.length ? `z.data - ${list(o.omit)}` : "z.data";
      // The inner query orders and pages over narrow columns only (zoho_leads_created_idx serves the default order without a sort,
      // and the wide jsonb `data` is never read for the rows skipped by OFFSET); `data` is fetched for the page's rows only.
      // No NULLS clause: the default (NULLS FIRST for DESC, LAST for ASC) is what the index stores.
      const sql = `SELECT ${data} AS data
                     FROM (SELECT id, ${col} AS k FROM zoho_leads ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
                            ORDER BY ${col} ${dir}, id ${dir} LIMIT ${limit + 1} OFFSET ${offset}) p
                     JOIN zoho_leads z ON z.id = p.id
                    ORDER BY p.k ${dir}, p.id ${dir}`;
      const got = await rows<Row>(sql, ...args);
      const more = got.length > limit;
      return { items: (more ? got.slice(0, limit) : got).map((r) => r.data as ListedLead), nextCursor: more ? String(offset + limit) : null };
    },

    async byPhoneDigits(digits) {
      const want = [...new Set(digits.map((d) => d.replace(/\D/g, "").slice(-10)).filter((d) => d.length === 10))];
      if (!want.length) return [];
      const got = await rows<Row>(
        `SELECT data FROM zoho_leads
          WHERE right(regexp_replace(coalesce(data->>'phone', ''), '[^0-9]', '', 'g'), 10) = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))
          ORDER BY created_at DESC NULLS LAST LIMIT 20`, JSON.stringify(want));
      return got.map((r) => r.data as ListedLead);
    },
    async count() { return Number((await rows<Row>("SELECT count(*)::int AS n FROM zoho_leads"))[0]!.n); },
    async sourceCounts() {
      return (await rows<Row>("SELECT NULLIF(data->>'leadSource', '') AS source, count(*)::int AS n FROM zoho_leads WHERE converted = false GROUP BY 1"))
        .map((r) => ({ source: (r.source as string | null) ?? null, n: Number(r.n) }));
    },
    async statusOwnerCounts() {
      return (await rows<Row>("SELECT status, owner_id, converted, count(*)::int AS n FROM zoho_leads GROUP BY status, owner_id, converted"))
        .map((r) => ({ status: (r.status as string | null) ?? null, ownerId: (r.owner_id as string | null) ?? null, converted: r.converted === true, n: Number(r.n) }));
    },
    async countConverted() { return Number((await rows<Row>("SELECT count(*)::int AS n FROM zoho_leads WHERE converted = true"))[0]!.n); },
    async countStale(beforeIso) { return Number((await rows<Row>("SELECT count(*)::int AS n FROM zoho_leads WHERE synced_at < $1::timestamptz", beforeIso))[0]!.n); },
    async staleIds(beforeIso, limit) {
      return (await rows<Row>("SELECT id FROM zoho_leads WHERE synced_at < $1::timestamptz ORDER BY id LIMIT $2::int", beforeIso, Math.max(Math.trunc(limit) || 1, 1))).map((r) => String(r.id));
    },
    async deleteStaleIds(ids, beforeIso) {
      if (!ids.length) return 0;
      return exec("DELETE FROM zoho_leads WHERE id = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb))) AND synced_at < $2::timestamptz", JSON.stringify(ids), beforeIso);
    },
  };
}
