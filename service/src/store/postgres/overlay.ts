/** Postgres OverlayStore (migration 003_overlay.sql). Semantics match store/memory/overlay.ts. */
import type pg from "pg";
import type { Activity, NextAction, RecordRef } from "../../schemas/canonical.js";
import type {
  Clock, OverlayConversation, OverlayRecord, OverlayRecordType, OverlayStore, OverlayTask,
} from "../../ports/index.js";
import { iso } from "../shared.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;
const ts = (v: unknown): string => iso(v as Date);

function toRecord(r: Row): OverlayRecord {
  return { type: r.record_type, id: r.record_id, local: r.local, data: r.data ?? {}, patch: r.patch ?? {}, updatedAt: ts(r.updated_at) };
}
function toTask(r: Row): OverlayTask {
  const t: OverlayTask = { ...(r.data as NextAction), status: r.status, createdAt: ts(r.created_at) };
  if (r.completed_at != null) t.completedAt = ts(r.completed_at);
  return t;
}

export function createPgOverlayStore(pool: pg.Pool, clock: Clock): OverlayStore {
  const now = () => clock.now().toISOString();
  const q = (sql: string, params: unknown[] = []) => pool.query(sql, params);
  const defined = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

  return {
    async getRecord(type, id) {
      const r = await q("SELECT * FROM overlay_records WHERE record_type=$1 AND record_id=$2", [type, id]);
      return r.rows[0] ? toRecord(r.rows[0]) : null;
    },
    async putLocal(type, id, data) {
      const r = await q(
        `INSERT INTO overlay_records (record_type, record_id, local, data, patch, updated_at) VALUES ($1,$2,true,$3,'{}'::jsonb,$4)
         ON CONFLICT (record_type, record_id) DO UPDATE SET local=true, data=EXCLUDED.data, patch='{}'::jsonb, updated_at=EXCLUDED.updated_at
         RETURNING *`, [type, id, JSON.stringify(data), now()]);
      return toRecord(r.rows[0]);
    },
    async patch(type, id, patch) {
      const r = await q(
        `INSERT INTO overlay_records (record_type, record_id, local, data, patch, updated_at) VALUES ($1,$2,false,'{}'::jsonb,$3,$4)
         ON CONFLICT (record_type, record_id) DO UPDATE SET patch=overlay_records.patch || EXCLUDED.patch, updated_at=EXCLUDED.updated_at
         RETURNING *`, [type, id, JSON.stringify(defined(patch)), now()]);
      return toRecord(r.rows[0]);
    },
    async listRecords(type: OverlayRecordType) {
      const r = await q("SELECT * FROM overlay_records WHERE record_type=$1 ORDER BY seq ASC", [type]);
      return r.rows.map(toRecord);
    },

    async addTask(t: NextAction) {
      const r = await q(
        `INSERT INTO overlay_tasks (id, linked_type, linked_id, local, data, status, created_at) VALUES ($1,$2,$3,true,$4,$5,$6)
         ON CONFLICT (id) DO UPDATE SET data=EXCLUDED.data, status=EXCLUDED.status RETURNING *`,
        [t.id, t.linked.type, t.linked.id, JSON.stringify(t), t.status, now()]);
      return toTask(r.rows[0]);
    },
    async getTask(id) {
      const r = await q("SELECT * FROM overlay_tasks WHERE id=$1 AND local=true", [id]);
      return r.rows[0] ? toTask(r.rows[0]) : null;
    },
    async completeTask(id, linked: RecordRef) {
      const t = now();
      const u = await q("UPDATE overlay_tasks SET status='done', completed_at=$2 WHERE id=$1 AND local=true AND status='open'", [id, t]);
      if (u.rowCount) return;
      await q(
        `INSERT INTO overlay_tasks (id, linked_type, linked_id, local, data, status, created_at, completed_at) VALUES ($1,$2,$3,false,'{}'::jsonb,'done',$4,$4)
         ON CONFLICT (id) DO NOTHING`, [id, linked.type, linked.id, t]);
    },
    async tasksFor(linked) {
      const r = await q("SELECT * FROM overlay_tasks WHERE linked_type=$1 AND linked_id=$2 AND local=true ORDER BY seq ASC", [linked.type, linked.id]);
      return r.rows.map(toTask);
    },
    async completedTaskIds(ids) {
      if (!ids.length) return [];
      const r = await q("SELECT id FROM overlay_tasks WHERE id = ANY($1) AND status='done'", [ids]);
      const done = new Set(r.rows.map((x) => x.id as string));
      return ids.filter((id) => done.has(id));
    },

    async addNote(n) {
      const t = now();
      await q("INSERT INTO overlay_notes (id, linked_type, linked_id, title, body, created_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING",
        [n.id, n.linked.type, n.linked.id, n.title, n.body, t]);
      return { ...n, createdAt: t };
    },
    async notesFor(linked) {
      const r = await q("SELECT * FROM overlay_notes WHERE linked_type=$1 AND linked_id=$2 ORDER BY seq ASC", [linked.type, linked.id]);
      return r.rows.map((x) => ({ id: x.id, linked: { type: x.linked_type, id: x.linked_id } as RecordRef, title: x.title, body: x.body, createdAt: ts(x.created_at) }));
    },

    async addActivity(a: Activity) {
      const act: Activity = { ...a, timestamp: iso(a.timestamp) };
      await q("INSERT INTO overlay_activities (id, linked_type, linked_id, at, data) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING",
        [act.id, act.linked.type, act.linked.id, act.timestamp, JSON.stringify(act)]);
      return act;
    },
    async activitiesFor(linked, limit) {
      const r = await q("SELECT data FROM overlay_activities WHERE linked_type=$1 AND linked_id=$2 ORDER BY at DESC, seq DESC LIMIT $3",
        [linked.type, linked.id, limit]);
      return r.rows.map((x) => x.data as Activity);
    },

    async upsertConversation(c) {
      const rec: OverlayConversation = { ...c, meetingTime: iso(c.meetingTime), updatedAt: now() };
      const r = await q(
        `INSERT INTO overlay_conversations (id, provider_ref, data, updated_at) VALUES ($1,$2,$3,$4)
         ON CONFLICT (provider_ref) DO UPDATE SET data = EXCLUDED.data || jsonb_build_object('id', overlay_conversations.id), updated_at=EXCLUDED.updated_at
         RETURNING data`, [c.id, c.providerRef, JSON.stringify(rec), rec.updatedAt]);
      return r.rows[0].data as OverlayConversation;
    },
    async conversationByProviderRef(ref) {
      const r = await q("SELECT data FROM overlay_conversations WHERE provider_ref=$1", [ref]);
      return r.rows[0] ? (r.rows[0].data as OverlayConversation) : null;
    },
  };
}
