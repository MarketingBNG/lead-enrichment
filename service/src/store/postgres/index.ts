/** Postgres Stores on Prisma. Schema: prisma/schema.prisma, migrations: prisma/migrations. Semantics match store/memory exactly. */
import type {
  AuditEntry, Clock, ConversationRecord, DeadLetter, IdGen, SendAttempt, Stores, StoredEvent,
} from "../../ports/index.js";
import type { EventEnvelope, EventStatus, EventType } from "../../schemas/events.js";
import type { RecordRef } from "../../schemas/canonical.js";
import type { ReviewItem, ReviewKind, ReviewStatus } from "../../schemas/review.js";
import { DEFAULT_LIMIT, ID_PREFIX, iso } from "../shared.js";
import { j, raw, type Db, type Row } from "./pool.js";
import { createPgOverlayStore } from "./overlay.js";
import { createPgRoleStore } from "./roles.js";
import { createPgApiKeyStore } from "./api-keys.js";
import { createPgEnrichmentStore } from "./enrichment.js";
import { createPgResearchStore } from "./research.js";
import { createPgLeadMirrorStore } from "./lead-mirror.js";
import { createPgStatusLogStore } from "./status-log.js";
import { createPgActivityStore } from "./activity.js";
import { createPgAiSpendStore } from "./ai-spend.js";
import { createPgNotificationStore } from "./notifications.js";
import { createPgCrmPushStore } from "./crm-push.js";

const ts = (v: unknown): string => iso(v as Date);

function toEvent(r: Row): StoredEvent {
  const e: StoredEvent = {
    event_id: r.event_id, event_type: r.event_type as EventType, occurred_at: ts(r.occurred_at), source: r.source,
    object_type: r.object_type, object_id: r.object_id, idempotency_key: r.idempotency_key,
    payload_version: r.payload_version, data: r.data, status: r.status as EventStatus, attempts: r.attempts,
    updatedAt: ts(r.updated_at),
  };
  if (r.last_error != null) e.lastError = r.last_error;
  return e;
}
function toDeadLetter(r: Row): DeadLetter {
  const d: DeadLetter = { id: r.id, eventId: r.event_id, event: r.event, reason: r.reason, createdAt: ts(r.created_at) };
  if (r.replayed_at != null) d.replayedAt = ts(r.replayed_at);
  return d;
}
function toAudit(r: Row): AuditEntry {
  return {
    id: r.id, at: ts(r.at), record: { type: r.record_type, id: r.record_id } as RecordRef, action: r.action,
    fields: r.fields, source: r.source, workflowVersion: r.workflow_version, actorType: r.actor_type,
    actorId: r.actor_id, reason: r.reason,
  };
}
function toReview(r: Row): ReviewItem {
  const i: ReviewItem = {
    id: r.id, kind: r.kind as ReviewKind, status: r.status as ReviewStatus,
    record: { type: r.record_type, id: r.record_id } as RecordRef, title: r.title, payload: r.payload,
    createdAt: ts(r.created_at), idempotencyKey: r.idempotency_key,
  };
  if (r.assignee_id != null) i.assigneeId = r.assignee_id;
  if (r.decided_at != null) i.decidedAt = ts(r.decided_at);
  if (r.decided_by != null) i.decidedBy = r.decided_by;
  if (r.decision_note != null) i.decisionNote = r.decision_note;
  if (r.edits != null) i.edits = r.edits;
  return i;
}
function toSend(r: Row): SendAttempt {
  const a: SendAttempt = { id: r.id, approvalId: r.approval_id, state: r.state, createdAt: ts(r.created_at), updatedAt: ts(r.updated_at) };
  if (r.message_id != null) a.messageId = r.message_id;
  if (r.error != null) a.error = r.error;
  return a;
}
function toConversation(r: Row): ConversationRecord {
  const c: ConversationRecord = {
    id: r.id, providerRef: r.provider_ref, meetingTime: ts(r.meeting_time),
    linked: r.linked_type != null ? ({ type: r.linked_type, id: r.linked_id } as RecordRef) : null,
    summary: r.summary, extraction: r.extraction, createdAt: ts(r.created_at),
  };
  if (r.transcript_url != null) c.transcriptUrl = r.transcript_url;
  return c;
}

export function createPgStores(db: Db, clock: Clock, ids: IdGen): Stores {
  const now = () => clock.now();
  const { rows, exec } = raw(db);

  return {
    events: {
      async claim(key, eventId) {
        return (await exec("INSERT INTO idempotency_keys (key, event_id, claimed_at) VALUES ($1,$2,$3::timestamptz) ON CONFLICT (key) DO NOTHING",
          key, eventId, now().toISOString())) === 1;
      },
      async release(key) { await db.idempotency_keys.deleteMany({ where: { key } }); },
      async record(e: EventEnvelope, status) {
        const t = now();
        await db.events.upsert({
          where: { event_id: e.event_id },
          create: {
            event_id: e.event_id, event_type: e.event_type, occurred_at: new Date(e.occurred_at), source: e.source,
            object_type: e.object_type, object_id: e.object_id, idempotency_key: e.idempotency_key,
            payload_version: e.payload_version, data: j(e.data), status, attempts: 0, updated_at: t,
          },
          update: { status, updated_at: t },
        });
      },
      async setStatus(eventId, status, error) {
        await db.events.updateMany({ where: { event_id: eventId }, data: { status, updated_at: now(), ...(error != null ? { last_error: error } : {}) } });
      },
      async incrementAttempts(eventId) {
        const r = await db.events.update({ where: { event_id: eventId }, data: { attempts: { increment: 1 }, updated_at: now() }, select: { attempts: true } })
          .catch(() => null);
        if (!r) throw new Error(`event not found: ${eventId}`);
        return r.attempts;
      },
      async get(eventId) {
        const r = await db.events.findUnique({ where: { event_id: eventId } });
        return r ? toEvent(r) : null;
      },
      async list(f) {
        const r = await db.events.findMany({
          where: { ...(f.status ? { status: f.status } : {}), ...(f.type ? { event_type: f.type } : {}) },
          orderBy: { seq: "asc" }, take: f.limit ?? DEFAULT_LIMIT,
        });
        return r.map(toEvent);
      },
      async countByStatus() {
        const g = await db.events.groupBy({ by: ["status"], _count: { _all: true } });
        const out: Record<string, number> = {};
        for (const x of g) out[x.status] = x._count._all;
        return out;
      },
      async pruneFinished(before) {
        const done = await db.events.findMany({ where: { status: { in: ["done", "skipped_duplicate"] }, updated_at: { lt: before } }, select: { event_id: true }, take: 5000 });
        const ids = done.map((d) => d.event_id);
        const events = ids.length ? (await db.events.deleteMany({ where: { event_id: { in: ids } } })).count : 0;
        const keys = (await db.idempotency_keys.deleteMany({ where: { claimed_at: { lt: before }, event_id: { in: ids } } })).count;
        return { events, keys };
      },
    },

    deadLetters: {
      async add(event, reason) {
        const r = await db.dead_letters.create({
          data: { id: ids.next(ID_PREFIX.deadLetter), event_id: event.event_id, event: j(event), reason, created_at: now() },
        });
        return toDeadLetter(r);
      },
      async list(limit = DEFAULT_LIMIT, opts) {
        const where = opts?.pending === undefined ? {} : { replayed_at: opts.pending ? null : { not: null } };
        return (await db.dead_letters.findMany({ where, orderBy: { seq: "desc" }, take: limit })).map(toDeadLetter);
      },
      async get(id) {
        const r = await db.dead_letters.findUnique({ where: { id } });
        return r ? toDeadLetter(r) : null;
      },
      async markReplayed(id) {
        return (await db.dead_letters.updateMany({ where: { id, replayed_at: null }, data: { replayed_at: now() } })).count > 0;
      },
      async clearReplayed(id) { await db.dead_letters.updateMany({ where: { id }, data: { replayed_at: null } }); },
      async count(opts) { return db.dead_letters.count(opts?.pending ? { where: { replayed_at: null } } : undefined); },
    },

    audit: {
      async append(e) {
        const r = await db.audit_log.create({
          data: {
            id: ids.next(ID_PREFIX.audit), at: now(), record_type: e.record.type, record_id: e.record.id, action: e.action,
            fields: j(e.fields), source: e.source, workflow_version: e.workflowVersion, actor_type: e.actorType,
            actor_id: e.actorId, reason: e.reason,
          },
        });
        return toAudit(r);
      },
      async forRecord(rec, limit = DEFAULT_LIMIT) {
        const r = await db.audit_log.findMany({ where: { record_type: rec.type, record_id: rec.id }, orderBy: { seq: "desc" }, take: limit });
        return r.map(toAudit);
      },
    },

    reviews: {
      async create(item) {
        const ins = await rows(
          `INSERT INTO review_items (id, kind, status, record_type, record_id, assignee_id, title, payload, created_at, idempotency_key)
           VALUES ($1,$2,'pending',$3,$4,$5,$6,$7::jsonb,$8::timestamptz,$9) ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
          ids.next(ID_PREFIX.review), item.kind, item.record.type, item.record.id, item.assigneeId ?? null, item.title,
          JSON.stringify(item.payload), now().toISOString(), item.idempotencyKey);
        if (ins[0]) return toReview(ins[0]);
        return toReview((await db.review_items.findUnique({ where: { idempotency_key: item.idempotencyKey } }))!);
      },
      async get(id) {
        const r = await db.review_items.findUnique({ where: { id } });
        return r ? toReview(r) : null;
      },
      async list(f) {
        const r = await db.review_items.findMany({
          where: { ...(f.kind ? { kind: f.kind } : {}), ...(f.status ? { status: f.status } : {}), ...(f.assigneeId ? { assignee_id: f.assigneeId } : f.assigneeIds ? { assignee_id: { in: f.assigneeIds } } : {}) },
          orderBy: { seq: f.newestFirst ? "desc" : "asc" }, take: f.limit ?? DEFAULT_LIMIT, ...(f.offset ? { skip: f.offset } : {}),
        });
        return r.map(toReview);
      },
      async decide(id, d) {
        const u = await db.review_items.updateMany({
          where: { id, status: "pending" },
          data: {
            status: d.status, decided_at: now(), decided_by: d.by,
            ...(d.note != null ? { decision_note: d.note } : {}), ...(d.edits !== undefined ? { edits: j(d.edits) } : {}),
          },
        });
        if (u.count !== 1) return null;
        const r = await db.review_items.findUnique({ where: { id } });
        return r ? toReview(r) : null;
      },
      async supersede(id) { await db.review_items.updateMany({ where: { id, status: "pending" }, data: { status: "superseded" } }); },
      async countByKind(f) {
        const g = await db.review_items.groupBy({
          by: ["kind"], _count: { _all: true },
          where: { ...(f.status ? { status: f.status } : {}), ...(f.assigneeId ? { assignee_id: f.assigneeId } : f.assigneeIds ? { assignee_id: { in: f.assigneeIds } } : {}) },
        });
        return Object.fromEntries(g.map((x) => [x.kind, x._count._all]));
      },
      async dismissUnlinkedCalls(d) {
        return exec(
          `UPDATE review_items SET status = 'rejected', decided_at = $1::timestamptz, decided_by = $2, decision_note = $3
            WHERE status = 'pending' AND kind = 'lead_quality' AND record_type = 'conversation' AND title LIKE 'Unlinked call%'
              AND (payload->'candidates' IS NULL OR payload->'candidates' = '[]'::jsonb)`,
          now().toISOString(), d.by, d.note ?? null);
      },
    },

    sends: {
      async begin(approvalId) {
        const t = now().toISOString();
        const ins = await rows(
          `INSERT INTO send_attempts (id, approval_id, state, created_at, updated_at) VALUES ($1,$2,'attempting',$3::timestamptz,$3::timestamptz)
           ON CONFLICT (approval_id) DO NOTHING RETURNING *`,
          ids.next(ID_PREFIX.send), approvalId, t);
        if (ins[0]) return { attempt: toSend(ins[0]), isNew: true };
        return { attempt: toSend((await db.send_attempts.findUnique({ where: { approval_id: approvalId } }))!), isNew: false };
      },
      async finish(id, state, data) {
        await db.send_attempts.updateMany({
          where: { id, state: { not: "sent" } },
          data: { state, updated_at: now(), ...(data?.messageId != null ? { message_id: data.messageId } : {}), ...(data?.error != null ? { error: data.error } : {}) },
        });
      },
      async byApproval(approvalId) {
        const r = await db.send_attempts.findUnique({ where: { approval_id: approvalId } });
        return r ? toSend(r) : null;
      },
      async listByState(state, updatedBefore, limit = DEFAULT_LIMIT) {
        const r = await db.send_attempts.findMany({
          where: { state, ...(updatedBefore ? { updated_at: { lt: new Date(updatedBefore) } } : {}) },
          orderBy: { updated_at: "desc" }, take: limit,
        });
        return r.map(toSend);
      },
    },

    conversations: {
      async upsert(c) {
        const fields = {
          meeting_time: new Date(c.meetingTime), linked_type: c.linked?.type ?? null, linked_id: c.linked?.id ?? null,
          transcript_url: c.transcriptUrl ?? null, summary: c.summary, extraction: j(c.extraction ?? null),
        };
        const r = await db.conversations.upsert({
          where: { provider_ref: c.providerRef },
          create: { id: c.id, provider_ref: c.providerRef, created_at: now(), ...fields },
          update: fields,
        });
        return toConversation(r);
      },
      async byProviderRef(ref) {
        const r = await db.conversations.findUnique({ where: { provider_ref: ref } });
        return r ? toConversation(r) : null;
      },
      async forRecord(ref, limit) {
        const r = await db.conversations.findMany({ where: { linked_type: ref.type, linked_id: ref.id }, orderBy: { meeting_time: "desc" }, take: limit });
        return r.map(toConversation);
      },
    },

    overlay: createPgOverlayStore(db, clock),
    roles: createPgRoleStore(db, clock),
    apiKeys: createPgApiKeyStore(db, clock, ids),
    enrichment: createPgEnrichmentStore(db, clock, ids),
    research: createPgResearchStore(db, clock, ids),
    leadMirror: createPgLeadMirrorStore(db),
    statusLog: createPgStatusLogStore(db),
    activity: createPgActivityStore(db),
    aiSpend: createPgAiSpendStore(db),
    notifications: createPgNotificationStore(db),
    crmPush: createPgCrmPushStore(db),

    kv: {
      async get(key) {
        return (await db.kv.findUnique({ where: { key }, select: { value: true } }))?.value ?? null;
      },
      async set(key, value) {
        const t = now();
        await db.kv.upsert({ where: { key }, create: { key, value, updated_at: t }, update: { value, updated_at: t } });
      },
      async tryLease(key, owner, ttlMs) {
        // Taken when free, already ours (renewed), or the holder stopped renewing it (crashed or stopped copy).
        const r = await db.$queryRawUnsafe<unknown[]>(
          `INSERT INTO kv (key, value, updated_at) VALUES ($1, $2, now())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
           WHERE kv.value = EXCLUDED.value OR kv.updated_at < now() - ($3::int * interval '1 millisecond')
           RETURNING key`, key, owner, Math.round(ttlMs));
        return r.length > 0;
      },
      async releaseLease(key, owner) {
        await db.$executeRawUnsafe(`UPDATE kv SET updated_at = 'epoch' WHERE key = $1 AND value = $2`, key, owner);
      },
    },
  };
}

export { createDb, type Db } from "./pool.js";
export { migrate } from "./migrate.js";
