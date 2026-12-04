/** Postgres OverlayStore on Prisma. Semantics match store/memory/overlay.ts. */
import type { Activity, NextAction, RecordRef } from "../../schemas/canonical.js";
import type {
  Clock, OverlayConversation, OverlayRecord, OverlayRecordType, OverlayStore, OverlayTask,
} from "../../ports/index.js";
import { iso } from "../shared.js";
import { j, raw, type Db, type Row } from "./pool.js";

const ts = (v: unknown): string => iso(v as Date);

function toRecord(r: Row): OverlayRecord {
  return { type: r.record_type, id: r.record_id, local: r.local, data: r.data ?? {}, patch: r.patch ?? {}, updatedAt: ts(r.updated_at) };
}
function toTask(r: Row): OverlayTask {
  const t: OverlayTask = { ...(r.data as NextAction), status: r.status, createdAt: ts(r.created_at) };
  if (r.completed_at != null) t.completedAt = ts(r.completed_at);
  return t;
}

export function createPgOverlayStore(db: Db, clock: Clock): OverlayStore {
  const now = () => clock.now();
  const { rows, exec } = raw(db);
  const defined = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

  return {
    async getRecord(type, id) {
      const r = await db.overlay_records.findUnique({ where: { record_type_record_id: { record_type: type, record_id: id } } });
      return r ? toRecord(r) : null;
    },
    async putLocal(type, id, data) {
      const t = now();
      const r = await db.overlay_records.upsert({
        where: { record_type_record_id: { record_type: type, record_id: id } },
        create: { record_type: type, record_id: id, local: true, data: j(data), patch: {}, updated_at: t },
        update: { local: true, data: j(data), patch: {}, updated_at: t },
      });
      return toRecord(r);
    },
    async patch(type, id, patch) {
      // jsonb merge (patch || new) must happen in one statement.
      const r = await rows(
        `INSERT INTO overlay_records (record_type, record_id, local, data, patch, updated_at) VALUES ($1,$2,false,'{}'::jsonb,$3::jsonb,$4::timestamptz)
         ON CONFLICT (record_type, record_id) DO UPDATE SET patch=overlay_records.patch || EXCLUDED.patch, updated_at=EXCLUDED.updated_at
         RETURNING *`, type, id, JSON.stringify(defined(patch)), now().toISOString());
      return toRecord(r[0]!);
    },
    async unpatch(type, id, keys) {
      if (!keys.length) return;
      await exec("UPDATE overlay_records SET patch = patch - ARRAY(SELECT jsonb_array_elements_text($3::jsonb)), updated_at = $4::timestamptz WHERE record_type = $1 AND record_id = $2", type, id, JSON.stringify(keys), now().toISOString());
    },
    async listRecords(type: OverlayRecordType) {
      return (await db.overlay_records.findMany({ where: { record_type: type }, orderBy: { seq: "asc" } })).map(toRecord);
    },

    async addTask(t: NextAction) {
      const r = await db.overlay_tasks.upsert({
        where: { id: t.id },
        create: { id: t.id, linked_type: t.linked.type, linked_id: t.linked.id, local: true, data: j(t), status: t.status, created_at: now() },
        update: { data: j(t), status: t.status },
      });
      return toTask(r);
    },
    async getTask(id) {
      const r = await db.overlay_tasks.findFirst({ where: { id, local: true } });
      return r ? toTask(r) : null;
    },
    async completeTask(id, linked: RecordRef) {
      const t = now();
      const u = await db.overlay_tasks.updateMany({ where: { id, local: true, status: "open" }, data: { status: "done", completed_at: t } });
      if (u.count) return;
      await exec(
        `INSERT INTO overlay_tasks (id, linked_type, linked_id, local, data, status, created_at, completed_at) VALUES ($1,$2,$3,false,'{}'::jsonb,'done',$4::timestamptz,$4::timestamptz)
         ON CONFLICT (id) DO NOTHING`, id, linked.type, linked.id, t.toISOString());
    },
    async tasksFor(linked) {
      return (await db.overlay_tasks.findMany({ where: { linked_type: linked.type, linked_id: linked.id, local: true }, orderBy: { seq: "asc" } })).map(toTask);
    },
    async completedTaskIds(ids) {
      if (!ids.length) return [];
      const r = await db.overlay_tasks.findMany({ where: { id: { in: ids }, status: "done" }, select: { id: true } });
      const done = new Set(r.map((x) => x.id));
      return ids.filter((id) => done.has(id));
    },

    async addNote(n) {
      const t = now();
      await db.overlay_notes.createMany({
        data: [{ id: n.id, linked_type: n.linked.type, linked_id: n.linked.id, title: n.title, body: n.body, created_at: t }], skipDuplicates: true,
      });
      return { ...n, createdAt: t.toISOString() };
    },
    async notesFor(linked) {
      const r = await db.overlay_notes.findMany({ where: { linked_type: linked.type, linked_id: linked.id }, orderBy: { seq: "asc" } });
      return r.map((x) => ({ id: x.id, linked: { type: x.linked_type, id: x.linked_id } as RecordRef, title: x.title, body: x.body, createdAt: ts(x.created_at) }));
    },

    async addActivity(a: Activity) {
      const act: Activity = { ...a, timestamp: iso(a.timestamp) };
      await db.overlay_activities.createMany({
        data: [{ id: act.id, linked_type: act.linked.type, linked_id: act.linked.id, at: new Date(act.timestamp), data: j(act) }], skipDuplicates: true,
      });
      return act;
    },
    async activitiesFor(linked, limit) {
      const r = await db.overlay_activities.findMany({
        where: { linked_type: linked.type, linked_id: linked.id }, orderBy: [{ at: "desc" }, { seq: "desc" }], take: limit, select: { data: true },
      });
      return r.map((x) => x.data as unknown as Activity);
    },

    async upsertConversation(c) {
      const rec: OverlayConversation = { ...c, meetingTime: iso(c.meetingTime), updatedAt: now().toISOString() };
      // Keeps the first id for a provider ref (jsonb merge in one statement).
      const r = await rows<{ data: OverlayConversation }>(
        `INSERT INTO overlay_conversations (id, provider_ref, data, updated_at) VALUES ($1,$2,$3::jsonb,$4::timestamptz)
         ON CONFLICT (provider_ref) DO UPDATE SET data = EXCLUDED.data || jsonb_build_object('id', overlay_conversations.id), updated_at=EXCLUDED.updated_at
         RETURNING data`, c.id, c.providerRef, JSON.stringify(rec), rec.updatedAt);
      return r[0]!.data;
    },
    async conversationByProviderRef(ref) {
      const r = await db.overlay_conversations.findUnique({ where: { provider_ref: ref }, select: { data: true } });
      return r ? (r.data as unknown as OverlayConversation) : null;
    },
  };
}
