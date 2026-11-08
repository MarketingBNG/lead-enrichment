/** Postgres Stores. Run migrations first (migrate.ts). Semantics match store/memory exactly. */
import type pg from "pg";
import type {
  AuditEntry, Clock, ConversationRecord, DeadLetter, IdGen, SendAttempt, Stores, StoredEvent,
} from "../../ports/index.js";
import type { EventEnvelope, EventStatus, EventType } from "../../schemas/events.js";
import type { RecordRef } from "../../schemas/canonical.js";
import type { ReviewItem, ReviewKind, ReviewStatus } from "../../schemas/review.js";
import { DEFAULT_LIMIT, ID_PREFIX, iso } from "../shared.js";
import { createPgOverlayStore } from "./overlay.js";
import { createPgRoleStore } from "./roles.js";
import { createPgEnrichmentStore } from "./enrichment.js";
import { createPgResearchStore } from "./research.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;
const ts = (v: unknown): string => iso(v as Date);
const json = (v: unknown): string | null => (v === undefined ? null : JSON.stringify(v));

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

export function createPgStores(pool: pg.Pool, clock: Clock, ids: IdGen): Stores {
  const now = () => clock.now().toISOString();
  const q = (sql: string, params: unknown[] = []) => pool.query(sql, params);

  return {
    events: {
      async claim(key, eventId) {
        const r = await q(
          "INSERT INTO idempotency_keys (key, event_id, claimed_at) VALUES ($1,$2,$3) ON CONFLICT (key) DO NOTHING RETURNING key",
          [key, eventId, now()]);
        return r.rowCount === 1;
      },
      async release(key) { await q("DELETE FROM idempotency_keys WHERE key=$1", [key]); },
      async record(e: EventEnvelope, status) {
        await q(
          `INSERT INTO events (event_id, event_type, occurred_at, source, object_type, object_id, idempotency_key,
             payload_version, data, status, attempts, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,$11)
           ON CONFLICT (event_id) DO UPDATE SET status=EXCLUDED.status, updated_at=EXCLUDED.updated_at`,
          [e.event_id, e.event_type, e.occurred_at, e.source, e.object_type, e.object_id, e.idempotency_key,
            e.payload_version, JSON.stringify(e.data), status, now()]);
      },
      async setStatus(eventId, status, error) {
        await q("UPDATE events SET status=$2, last_error=COALESCE($3, last_error), updated_at=$4 WHERE event_id=$1",
          [eventId, status, error ?? null, now()]);
      },
      async incrementAttempts(eventId) {
        const r = await q("UPDATE events SET attempts=attempts+1, updated_at=$2 WHERE event_id=$1 RETURNING attempts", [eventId, now()]);
        if (r.rowCount !== 1) throw new Error(`event not found: ${eventId}`);
        return r.rows[0].attempts as number;
      },
      async get(eventId) {
        const r = await q("SELECT * FROM events WHERE event_id=$1", [eventId]);
        return r.rows[0] ? toEvent(r.rows[0]) : null;
      },
      async list(f) {
        const r = await q(
          `SELECT * FROM events WHERE ($1::text IS NULL OR status=$1) AND ($2::text IS NULL OR event_type=$2)
           ORDER BY seq ASC LIMIT $3`,
          [f.status ?? null, f.type ?? null, f.limit ?? DEFAULT_LIMIT]);
        return r.rows.map(toEvent);
      },
    },

    deadLetters: {
      async add(event, reason) {
        const r = await q(
          "INSERT INTO dead_letters (id, event_id, event, reason, created_at) VALUES ($1,$2,$3,$4,$5) RETURNING *",
          [ids.next(ID_PREFIX.deadLetter), event.event_id, JSON.stringify(event), reason, now()]);
        return toDeadLetter(r.rows[0]);
      },
      async list(limit = DEFAULT_LIMIT) {
        return (await q("SELECT * FROM dead_letters ORDER BY seq DESC LIMIT $1", [limit])).rows.map(toDeadLetter);
      },
      async get(id) {
        const r = await q("SELECT * FROM dead_letters WHERE id=$1", [id]);
        return r.rows[0] ? toDeadLetter(r.rows[0]) : null;
      },
      async markReplayed(id) {
        const r = await q("UPDATE dead_letters SET replayed_at=$2 WHERE id=$1 AND replayed_at IS NULL RETURNING id", [id, now()]);
        return r.rows.length > 0;
      },
      async clearReplayed(id) { await q("UPDATE dead_letters SET replayed_at=NULL WHERE id=$1", [id]); },
      async count() { return Number((await q("SELECT count(*)::int AS n FROM dead_letters")).rows[0].n); },
    },

    audit: {
      async append(e) {
        const r = await q(
          `INSERT INTO audit_log (id, at, record_type, record_id, action, fields, source, workflow_version, actor_type, actor_id, reason)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
          [ids.next(ID_PREFIX.audit), now(), e.record.type, e.record.id, e.action, JSON.stringify(e.fields), e.source,
            e.workflowVersion, e.actorType, e.actorId, e.reason]);
        return toAudit(r.rows[0]);
      },
      async forRecord(rec, limit = DEFAULT_LIMIT) {
        const r = await q("SELECT * FROM audit_log WHERE record_type=$1 AND record_id=$2 ORDER BY seq DESC LIMIT $3",
          [rec.type, rec.id, limit]);
        return r.rows.map(toAudit);
      },
    },

    reviews: {
      async create(item) {
        const r = await q(
          `INSERT INTO review_items (id, kind, status, record_type, record_id, assignee_id, title, payload, created_at, idempotency_key)
           VALUES ($1,$2,'pending',$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
          [ids.next(ID_PREFIX.review), item.kind, item.record.type, item.record.id, item.assigneeId ?? null, item.title,
            JSON.stringify(item.payload), now(), item.idempotencyKey]);
        if (r.rows[0]) return toReview(r.rows[0]);
        const ex = await q("SELECT * FROM review_items WHERE idempotency_key=$1", [item.idempotencyKey]);
        return toReview(ex.rows[0]);
      },
      async get(id) {
        const r = await q("SELECT * FROM review_items WHERE id=$1", [id]);
        return r.rows[0] ? toReview(r.rows[0]) : null;
      },
      async list(f) {
        const r = await q(
          `SELECT * FROM review_items WHERE ($1::text IS NULL OR kind=$1) AND ($2::text IS NULL OR status=$2)
             AND ($3::text IS NULL OR assignee_id=$3) ORDER BY seq ASC LIMIT $4`,
          [f.kind ?? null, f.status ?? null, f.assigneeId ?? null, f.limit ?? DEFAULT_LIMIT]);
        return r.rows.map(toReview);
      },
      async decide(id, d) {
        const r = await q(
          `UPDATE review_items SET status=$2, decided_at=$3, decided_by=$4,
             decision_note=COALESCE($5, decision_note), edits=COALESCE($6::jsonb, edits)
           WHERE id=$1 AND status='pending' RETURNING *`,
          [id, d.status, now(), d.by, d.note ?? null, json(d.edits)]);
        return r.rows[0] ? toReview(r.rows[0]) : null;
      },
      async supersede(id) { await q("UPDATE review_items SET status='superseded' WHERE id=$1 AND status='pending'", [id]); },
    },

    sends: {
      async begin(approvalId) {
        const t = now();
        const r = await q(
          `INSERT INTO send_attempts (id, approval_id, state, created_at, updated_at) VALUES ($1,$2,'attempting',$3,$3)
           ON CONFLICT (approval_id) DO NOTHING RETURNING *`,
          [ids.next(ID_PREFIX.send), approvalId, t]);
        if (r.rows[0]) return { attempt: toSend(r.rows[0]), isNew: true };
        const ex = await q("SELECT * FROM send_attempts WHERE approval_id=$1", [approvalId]);
        return { attempt: toSend(ex.rows[0]), isNew: false };
      },
      async finish(id, state, data) {
        await q(
          `UPDATE send_attempts SET state=$2, message_id=COALESCE($3, message_id), error=COALESCE($4, error), updated_at=$5
           WHERE id=$1 AND state<>'sent'`,
          [id, state, data?.messageId ?? null, data?.error ?? null, now()]);
      },
      async byApproval(approvalId) {
        const r = await q("SELECT * FROM send_attempts WHERE approval_id=$1", [approvalId]);
        return r.rows[0] ? toSend(r.rows[0]) : null;
      },
      async listByState(state, updatedBefore, limit = DEFAULT_LIMIT) {
        const r = await q(
          "SELECT * FROM send_attempts WHERE state=$1 AND ($2::timestamptz IS NULL OR updated_at < $2::timestamptz) ORDER BY updated_at DESC LIMIT $3",
          [state, updatedBefore ?? null, limit]);
        return r.rows.map(toSend);
      },
    },

    conversations: {
      async upsert(c) {
        const r = await q(
          `INSERT INTO conversations (id, provider_ref, meeting_time, linked_type, linked_id, transcript_url, summary, extraction, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (provider_ref) DO UPDATE SET meeting_time=EXCLUDED.meeting_time, linked_type=EXCLUDED.linked_type,
             linked_id=EXCLUDED.linked_id, transcript_url=EXCLUDED.transcript_url, summary=EXCLUDED.summary,
             extraction=EXCLUDED.extraction
           RETURNING *`,
          [c.id, c.providerRef, c.meetingTime, c.linked?.type ?? null, c.linked?.id ?? null, c.transcriptUrl ?? null,
            c.summary, JSON.stringify(c.extraction ?? null), now()]);
        return toConversation(r.rows[0]);
      },
      async byProviderRef(ref) {
        const r = await q("SELECT * FROM conversations WHERE provider_ref=$1", [ref]);
        return r.rows[0] ? toConversation(r.rows[0]) : null;
      },
    },

    overlay: createPgOverlayStore(pool, clock),
    roles: createPgRoleStore(pool, clock),
    enrichment: createPgEnrichmentStore(pool, clock, ids),
    research: createPgResearchStore(pool, clock, ids),

    kv: {
      async get(key) {
        const r = await q("SELECT value FROM kv WHERE key=$1", [key]);
        return r.rows[0] ? (r.rows[0].value as string) : null;
      },
      async set(key, value) {
        await q("INSERT INTO kv (key, value, updated_at) VALUES ($1,$2,$3) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=EXCLUDED.updated_at",
          [key, value, now()]);
      },
    },
  };
}

export { createPool } from "./pool.js";
export { migrate } from "./migrate.js";
