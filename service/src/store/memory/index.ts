/**
 * In-memory Stores. Semantics mirror the Postgres implementation exactly (see test/store/contract.ts):
 * events.list oldest first; deadLetters.list and audit.forRecord newest first; reviews.list oldest first.
 */
import type {
  AuditEntry, Clock, ConversationRecord, DeadLetter, IdGen, SendAttempt, Stores, StoredEvent,
} from "../../ports/index.js";
import type { EventEnvelope } from "../../schemas/events.js";
import type { ReviewItem } from "../../schemas/review.js";
import { DEFAULT_LIMIT, ID_PREFIX, iso } from "../shared.js";
import { createMemoryOverlayStore } from "./overlay.js";
import { createMemoryRoleStore } from "../roles.js";
import { createMemoryApiKeyStore } from "../api-keys.js";
import { createMemoryEnrichmentStore } from "./enrichment.js";
import { createMemoryResearchStore } from "./research.js";
import { createMemoryLeadMirrorStore } from "./lead-mirror.js";
import { createMemoryStatusLogStore } from "./status-log.js";
import { createMemoryActivityStore } from "./activity.js";
import { createMemoryAiSpendStore } from "./ai-spend.js";
import { createMemoryNotificationStore } from "./notifications.js";
import { createMemoryCrmPushStore } from "./crm-push.js";

const clone = <T>(v: T): T => structuredClone(v);

export function createMemoryStores(clock: Clock, ids: IdGen): Stores {
  const now = () => clock.now().toISOString();
  const keys = new Map<string, { eventId: string; claimedAt: string }>();
  const events = new Map<string, StoredEvent>(); // Map preserves insertion order == seq
  const deadLetters: DeadLetter[] = [];
  const audit: AuditEntry[] = [];
  const reviews = new Map<string, ReviewItem>();
  const reviewByKey = new Map<string, string>();
  const sends = new Map<string, SendAttempt>(); // by approvalId
  const conversations = new Map<string, ConversationRecord>(); // by providerRef
  const kv = new Map<string, string>();

  return {
    events: {
      async claim(key, eventId) {
        if (keys.has(key)) return false;
        keys.set(key, { eventId, claimedAt: now() });
        return true;
      },
      async release(key) { keys.delete(key); },
      async record(e: EventEnvelope, status) {
        const existing = events.get(e.event_id);
        if (existing) {
          existing.status = status;
          existing.updatedAt = now();
          return;
        }
        events.set(e.event_id, { ...clone(e), occurred_at: iso(e.occurred_at), status, attempts: 0, updatedAt: now() });
      },
      async setStatus(eventId, status, error) {
        const e = events.get(eventId);
        if (!e) return;
        e.status = status;
        if (error !== undefined) e.lastError = error;
        e.updatedAt = now();
      },
      async incrementAttempts(eventId) {
        const e = events.get(eventId);
        if (!e) throw new Error(`event not found: ${eventId}`);
        e.attempts += 1;
        e.updatedAt = now();
        return e.attempts;
      },
      async get(eventId) { const e = events.get(eventId); return e ? clone(e) : null; },
      async list(f) {
        return [...events.values()]
          .filter((e) => (f.status === undefined || e.status === f.status) && (f.type === undefined || e.event_type === f.type))
          .slice(0, f.limit ?? DEFAULT_LIMIT)
          .map(clone);
      },
    },

    deadLetters: {
      async add(event, reason) {
        const dl: DeadLetter = { id: ids.next(ID_PREFIX.deadLetter), eventId: event.event_id, event: clone(event), reason, createdAt: now() };
        deadLetters.push(dl);
        return clone(dl);
      },
      async list(limit = DEFAULT_LIMIT, opts) { return [...deadLetters].reverse().filter((d) => opts?.pending === undefined || !d.replayedAt === opts.pending).slice(0, limit).map(clone); },
      async get(id) { const d = deadLetters.find((x) => x.id === id); return d ? clone(d) : null; },
      async markReplayed(id) {
        const d = deadLetters.find((x) => x.id === id);
        if (!d || d.replayedAt) return false;
        d.replayedAt = now();
        return true;
      },
      async clearReplayed(id) { const d = deadLetters.find((x) => x.id === id); if (d) delete d.replayedAt; },
      async count(opts) { return opts?.pending ? deadLetters.filter((d) => !d.replayedAt).length : deadLetters.length; },
    },

    audit: {
      async append(e) {
        const entry: AuditEntry = { ...clone(e), id: ids.next(ID_PREFIX.audit), at: now() };
        audit.push(entry);
        return clone(entry);
      },
      async forRecord(r, limit = DEFAULT_LIMIT) {
        return audit.filter((a) => a.record.type === r.type && a.record.id === r.id).reverse().slice(0, limit).map(clone);
      },
    },

    reviews: {
      async create(item) {
        const id = ids.next(ID_PREFIX.review);
        const existingId = reviewByKey.get(item.idempotencyKey);
        if (existingId) return clone(reviews.get(existingId)!);
        const created: ReviewItem = { ...clone(item), id, status: "pending", createdAt: now() };
        reviews.set(id, created);
        reviewByKey.set(item.idempotencyKey, id);
        return clone(created);
      },
      async get(id) { const r = reviews.get(id); return r ? clone(r) : null; },
      async list(f) {
        const all = [...reviews.values()]
          .filter((r) => (f.kind === undefined || r.kind === f.kind)
            && (f.status === undefined || r.status === f.status)
            && (f.assigneeId === undefined || r.assigneeId === f.assigneeId)
            && (f.assigneeIds === undefined || (!!r.assigneeId && f.assigneeIds.includes(r.assigneeId))));
        if (f.newestFirst) all.reverse();
        const off = f.offset ?? 0;
        return all
          .slice(off, off + (f.limit ?? DEFAULT_LIMIT))
          .map(clone);
      },
      async decide(id, d) {
        const r = reviews.get(id);
        if (!r || r.status !== "pending") return null;
        r.status = d.status;
        r.decidedAt = now();
        r.decidedBy = d.by;
        if (d.note !== undefined) r.decisionNote = d.note;
        if (d.edits !== undefined) r.edits = clone(d.edits);
        return clone(r);
      },
      async supersede(id) {
        const r = reviews.get(id);
        if (r && r.status === "pending") r.status = "superseded";
      },
      async countByKind(f) {
        const out: Record<string, number> = {};
        for (const r of reviews.values()) {
          if ((f.status !== undefined && r.status !== f.status) || (f.assigneeId !== undefined && r.assigneeId !== f.assigneeId)) continue;
          if (f.assigneeIds !== undefined && !(r.assigneeId && f.assigneeIds.includes(r.assigneeId))) continue;
          out[r.kind] = (out[r.kind] ?? 0) + 1;
        }
        return out;
      },
      async dismissUnlinkedCalls(d) {
        let n = 0;
        for (const r of reviews.values()) {
          const cands = (r.payload as { candidates?: unknown }).candidates;
          if (r.status !== "pending" || r.kind !== "lead_quality" || r.record.type !== "conversation" || !r.title.startsWith("Unlinked call")) continue;
          if (Array.isArray(cands) && cands.length > 0) continue;
          r.status = "rejected"; r.decidedAt = now(); r.decidedBy = d.by;
          if (d.note !== undefined) r.decisionNote = d.note;
          n++;
        }
        return n;
      },
    },

    sends: {
      async begin(approvalId) {
        const id = ids.next(ID_PREFIX.send);
        const existing = sends.get(approvalId);
        if (existing) return { attempt: clone(existing), isNew: false };
        const t = now();
        const attempt: SendAttempt = { id, approvalId, state: "attempting", createdAt: t, updatedAt: t };
        sends.set(approvalId, attempt);
        return { attempt: clone(attempt), isNew: true };
      },
      async finish(id, state, data) {
        const a = [...sends.values()].find((x) => x.id === id);
        if (!a || a.state === "sent") return;
        a.state = state;
        if (data?.messageId !== undefined) a.messageId = data.messageId;
        if (data?.error !== undefined) a.error = data.error;
        a.updatedAt = now();
      },
      async byApproval(approvalId) { const a = sends.get(approvalId); return a ? clone(a) : null; },
      async listByState(state, updatedBefore, limit = DEFAULT_LIMIT) {
        return [...sends.values()]
          .filter((a) => a.state === state && (updatedBefore === undefined || Date.parse(a.updatedAt) < Date.parse(updatedBefore)))
          .reverse().slice(0, limit).map(clone);
      },
    },

    conversations: {
      async upsert(c) {
        const existing = conversations.get(c.providerRef);
        const rec: ConversationRecord = {
          ...clone(c),
          meetingTime: iso(c.meetingTime),
          id: existing ? existing.id : c.id,
          createdAt: existing ? existing.createdAt : now(),
        };
        if (rec.transcriptUrl === undefined) delete rec.transcriptUrl;
        if (rec.extraction === undefined) rec.extraction = null;
        conversations.set(c.providerRef, rec);
        return clone(rec);
      },
      async byProviderRef(ref) { const c = conversations.get(ref); return c ? clone(c) : null; },
      async forRecord(ref, limit) {
        return [...conversations.values()].filter((c) => c.linked?.type === ref.type && c.linked.id === ref.id)
          .sort((a, b) => b.meetingTime.localeCompare(a.meetingTime)).slice(0, limit).map(clone);
      },
    },

    overlay: createMemoryOverlayStore(clock),
    roles: createMemoryRoleStore(clock),
    apiKeys: createMemoryApiKeyStore(clock, ids),
    enrichment: createMemoryEnrichmentStore(clock, ids),
    research: createMemoryResearchStore(clock, ids),
    leadMirror: createMemoryLeadMirrorStore(),
    statusLog: createMemoryStatusLogStore(),
    activity: createMemoryActivityStore(),
    aiSpend: createMemoryAiSpendStore(),
    notifications: createMemoryNotificationStore(),
    crmPush: createMemoryCrmPushStore(),

    kv: {
      async get(key) { return kv.get(key) ?? null; },
      async set(key, value) { kv.set(key, value); },
    },
  };
}
